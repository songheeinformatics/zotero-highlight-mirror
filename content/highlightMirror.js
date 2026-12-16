/* global Zotero, Services, ChromeUtils */
"use strict";

/**
 * Highlight Mirror for Zotero 7+
 *
 * 1) 번역 노트의 하이라이트  →  원문 PDF 하이라이트 주석 (댓글 = 번역문)
 * 2) 원문 PDF  →  Claude 또는 OpenAI API로 단락 단위 번역 노트 + 원문 대응표
 * 3) 노트 → PDF 반영은 우클릭 메뉴로만 (노트를 고칠 때마다 자동 반영하지 않음 — 읽는 중 리더가 튀는 문제)
 *
 * 모듈 구성: noteParser / pdfText / matcher / claude / annotator / state / ui / prefs
 */
var HighlightMirror = {
	id: null,
	version: null,
	rootURI: null,
	PREF_BRANCH: "extensions.highlightmirror.",
	TAG: "highlight-mirror",
	API_URL: "https://api.anthropic.com/v1/messages",
	API_VERSION: "2026-10-21",
	OPENAI_API_URL: "https://api.openai.com/v1/responses",

	_notifierID: null,
	_timers: new Map(), // noteID -> timer id
	_running: new Set(), // noteID currently syncing
	_windows: new Set(),
	_pdfCache: new Map(), // attachmentID -> {mtime, pages}
	_run: null, // 지금 도는 번역 {parentID, stop, cancels, done, total, …}
	_queueGen: 0, // 중단하면 올려서 대기 중이던 번역도 취소

	// ------------------------------------------------------------------ core
	init({ id, version, rootURI }) {
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;
	},

	log(msg) {
		Zotero.debug(`[HighlightMirror] ${msg}`);
	},

	pref(key) {
		return Zotero.Prefs.get(this.PREF_BRANCH + key, true);
	},

	setPref(key, value) {
		return Zotero.Prefs.set(this.PREF_BRANCH + key, value, true);
	},

	win() {
		return Zotero.getMainWindow();
	},

	get io() {
		return globalThis.IOUtils || this.win().IOUtils;
	},

	get paths() {
		return globalThis.PathUtils || this.win().PathUtils;
	},

	async main() {
		this._notifierID = Zotero.Notifier.registerObserver(
			this.notifier, ["item"], "highlightMirror");
		await this.state.ensureDir();
		this.server.register();
		this.registerReaderMenu();
		let win = this.win();
		if (win) {
			this._timers.set("unfinished", win.setTimeout(() => {
				this._timers.delete("unfinished");
				this.noticeUnfinished().catch(e => this.log(`noticeUnfinished: ${e}`));
			}, 15000));
		}
	},

	shutdown() {
		// 진행 중인 번역은 구간마다 저장되어 있으므로 요청만 끊는다. 이 뒤로는 노트에 쓰지 않는다
		if (this._run) this._run.dead = true;
		this.stopTranslation();
		if (this._notifierID) {
			Zotero.Notifier.unregisterObserver(this._notifierID);
		}
		this.server.unregister();
		this.unregisterReaderMenu();
		for (let t of this._timers.values()) {
			this.win()?.clearTimeout(t);
		}
		this._timers.clear();
		this._pdfCache.clear();
	},

	notify(headline, text, ms = 6000) {
		try {
			let pw = new Zotero.ProgressWindow({ closeOnClick: true });
			pw.changeHeadline(`Highlight Mirror: ${headline}`);
			if (text) pw.addDescription(text);
			pw.show();
			pw.startCloseTimer(ms);
		}
		catch (e) {
			this.log(`${headline} — ${text}`);
		}
	},

	// ------------------------------------------------------------ notifier
	notifier: {
		notify(event, type, ids, _extra) {
			if (type !== "item" || !["add", "modify"].includes(event)) return;
			let HM = HighlightMirror;
			for (let id of ids) {
				let item = Zotero.Items.get(id);
				if (!item) continue;
				// 노트 하이라이트 → PDF 주석은 자동으로 하지 않는다(우클릭 메뉴로만).
				// 새 PDF 첨부 → 번역 노트
				if (event === "add" && item.isAttachment() && item.parentItemID && HM.pref("autoTranslate")) {
					if (item.isPDFAttachment()) HM.scheduleTranslate(item.id);
				}
			}
		},
	},

	/**
	 * PDF가 새로 추가되면 파일이 실제로 내려온 뒤 번역을 시작한다.
	 * (웹에서 저장하면 아이템이 먼저 생기고 파일은 몇 초 뒤 도착하므로 재시도)
	 */
	scheduleTranslate(attachmentID, attempt = 0) {
		let win = this.win();
		let key = `t${attachmentID}`;
		if (this._timers.has(key)) win.clearTimeout(this._timers.get(key));
		let delay = attempt === 0 ? 8000 : 15000;
		this._timers.set(key, win.setTimeout(async () => {
			this._timers.delete(key);
			let att = Zotero.Items.get(attachmentID);
			if (!att || !att.parentItemID) return;
			let path = await att.getFilePathAsync();
			if (!path) {
				if (attempt < 12) this.scheduleTranslate(attachmentID, attempt + 1);
				else this.log(`autoTranslate: file never arrived for ${att.key}`);
				return;
			}
			let parent = Zotero.Items.get(att.parentItemID);
			try {
				await this.autoTranslate(parent, att);
			}
			catch (e) {
				this.log(`autoTranslate failed: ${e}\n${e.stack || ""}`);
				this.notify("자동 번역 실패", String(e.message || e), 10000);
			}
		}, delay));
	},

	hasTranslationNote(parent) {
		return Zotero.Items.get(parent.getNotes()).some(n => n.getTags().some(t => t.tag === this.TAG));
	},

	/** 자동 번역 전 검사: 키, 중복, 길이, 언어 */
	async autoTranslate(parent, pdf) {
		if (!this.claude.keyFor(this.claude.mainModel())) {
			this.log("autoTranslate: no API key, skipping");
			return;
		}
		if (this.hasTranslationNote(parent)) {
			this.log(`autoTranslate: ${parent.key} already has a translation note`);
			return;
		}
		let pages = await this.pdfText.getPages(pdf);
		let maxPages = Number(this.pref("maxPages")) || 60;
		if (pages.length > maxPages) {
			this.notify("자동 번역 건너뜀", `${pages.length}쪽은 설정된 한도(${maxPages}쪽)를 넘습니다. 필요하면 우클릭 메뉴로 직접 실행하세요.`, 10000);
			return;
		}
		let sample = pages.slice(0, 3).map(p => p.text).join(" ");
		if (this.looksLikeTargetLanguage(sample)) {
			this.log(`autoTranslate: ${parent.key} already in target language, skipping`);
			return;
		}
		await this.translateItem(parent, { pages });
	},

	/** 대상 언어(기본 한국어)로 이미 쓰인 문서인지 — 한글 비율로 판단 */
	looksLikeTargetLanguage(text) {
		let lang = (this.pref("targetLang") || "한국어");
		let letters = (text.match(/\p{L}/gu) || []).length;
		if (!letters) return false;
		let re = /한국어|korean/i.test(lang) ? /\p{Script=Hangul}/gu
			: /日本語|japanese/i.test(lang) ? /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu
			: /中文|chinese/i.test(lang) ? /\p{Script=Han}/gu
			: null;
		if (!re) return false;
		return (text.match(re) || []).length / letters > 0.2;
	},

	// ------------------------------------------------------------------- UI
	addToWindow(window) {
		let doc = window.document;
		if (doc.getElementById("hm-menu-sep")) return;
		let menu = doc.getElementById("zotero-itemmenu");
		if (!menu) return;

		let sep = doc.createXULElement("menuseparator");
		sep.id = "hm-menu-sep";

		let sync = doc.createXULElement("menuitem");
		sync.id = "hm-menu-sync";
		sync.setAttribute("label", "노트 하이라이트 → PDF 주석 (Highlight Mirror)");
		sync.addEventListener("command", () => this.syncSelected(window));

		let translate = doc.createXULElement("menuitem");
		translate.id = "hm-menu-translate";
		translate.setAttribute("label", "번역 노트 만들기·다듬기 (AI)");
		translate.addEventListener("command", () => this.translateSelected(window));

		let pick = doc.createXULElement("menuitem");
		pick.id = "hm-menu-pages";
		pick.setAttribute("label", "쪽 골라 번역하기… (AI)");
		pick.addEventListener("command", () => this.translatePages(window).catch(e => this.log(`translatePages: ${e}`)));

		menu.append(sep, sync, translate, pick);
		let onShowing = (ev) => { if (ev.target === menu) this.updateMenu(window); };
		menu.addEventListener("popupshowing", onShowing);
		window.__hmOnShowing = onShowing;

		// 번역 중에만 보이는 중단 버튼(탭 줄 오른쪽, PDF를 보는 중에도 보임)
		let anchor = doc.getElementById("zotero-tb-sync-error") || doc.getElementById("zotero-tb-sync");
		if (anchor) {
			let btn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
			btn.id = "hm-stop-button";
			btn.hidden = true;
			btn.style.cssText = "margin: 0 6px; padding: 2px 10px; white-space: nowrap; border: none; border-radius: 5px; background: #c0392b; color: #fff; font-size: 12px; -moz-window-dragging: no-drag;";
			btn.addEventListener("click", () => this.stopTranslation());
			anchor.before(btn);
		}
		this._windows.add(window);
		this.updateRunUI();
	},

	parentsOf(items) {
		let parents = new Set();
		for (let item of items) {
			if (item.isRegularItem()) parents.add(item);
			else if (item.parentItemID) parents.add(Zotero.Items.get(item.parentItemID));
		}
		return [...parents];
	},

	/** 우클릭 메뉴를 열 때 상황에 맞게 이름을 바꾼다: 번역 중단 / 이어서 번역하기 / 번역 노트 만들기 */
	updateMenu(window) {
		let el = window.document.getElementById("hm-menu-translate");
		if (!el) return;
		el.dataset.mode = "";
		el.setAttribute("label", "번역 노트 만들기·다듬기 (AI)");
		let pick = window.document.getElementById("hm-menu-pages");
		if (pick) pick.hidden = true;
		try {
			let parents = this.parentsOf(window.ZoteroPane.getSelectedItems());
			if (this._run && parents.some(p => p.id === this._run.parentID)) {
				el.dataset.mode = "stop";
				el.setAttribute("label", `번역 중단 (${this._run.done}/${this._run.total} 구간까지 저장)`);
				return;
			}
			if (parents.length !== 1) return;
			if (pick) pick.hidden = false;
			this.unfinishedNote(parents[0]).then((note) => {
				if (note && pick) pick.hidden = true; // 끝나지 않은 번역부터 이어서 하게 한다
				if (!note || el.dataset.mode) return;
				let at = note.getNote().match(/⏳[^<]*?(\d+\/\d+) 구간/);
				el.setAttribute("label", `이어서 번역하기${at ? ` (${at[1]} 구간까지 완료)` : ""}`);
			}).catch(e => this.log(`updateMenu: ${e}`));
		}
		catch (e) { this.log(`updateMenu: ${e}`); }
	},

	/** PDF 리더 화면 우클릭 메뉴: 이 논문의 노트 하이라이트를 지금 PDF에 반영 */
	registerReaderMenu() {
		if (this._readerHandler || !Zotero.Reader?.registerEventListener) return;
		this._readerHandler = ({ reader, append }) => {
			append({
				label: "노트 하이라이트 → PDF 주석 (Highlight Mirror)",
				onCommand: () => this.syncForReader(reader),
			});
		};
		Zotero.Reader.registerEventListener("createViewContextMenu", this._readerHandler, this.id);
	},

	unregisterReaderMenu() {
		if (!this._readerHandler) return;
		try {
			Zotero.Reader.unregisterEventListener("createViewContextMenu", this._readerHandler);
		}
		catch (e) { /* 이미 해제됨 */ }
		this._readerHandler = null;
	},

	async syncForReader(reader) {
		let att = Zotero.Items.get(reader.itemID);
		if (!att || !att.parentItemID) {
			this.notify("대상 없음", "상위 아이템이 있는 PDF에서만 쓸 수 있습니다.");
			return;
		}
		let notes = this._collectNotes([att]);
		if (!notes.length) {
			this.notify("대상 없음", "이 논문에 노트가 없습니다.");
			return;
		}
		for (let note of notes) {
			try {
				await this.syncNote(note, { manual: true });
			}
			catch (e) {
				this.log(`sync error: ${e}
${e.stack || ""}`);
				this.notify("오류", String(e.message || e), 10000);
			}
		}
	},

	removeFromWindow(window) {
		let doc = window.document;
		if (doc.getElementById("hm-start")) this._closeStart?.();
		for (let id of ["hm-menu-sep", "hm-menu-sync", "hm-menu-translate", "hm-menu-pages", "hm-menu-polish", "hm-stop-button"]) {
			let el = doc.getElementById(id);
			if (el) el.remove();
		}
		if (window.__hmOnShowing) {
			doc.getElementById("zotero-itemmenu")?.removeEventListener("popupshowing", window.__hmOnShowing);
			delete window.__hmOnShowing;
		}
		this._windows.delete(window);
	},

	removeFromAllWindows() {
		for (let win of Zotero.getMainWindows()) {
			this.removeFromWindow(win);
		}
	},

	/** 선택된 아이템에서 처리할 번역 노트 목록을 모은다. */
	_collectNotes(items) {
		let notes = [];
		for (let item of items) {
			if (item.isNote() && item.parentItemID) {
				notes.push(item);
			}
			else if (item.isRegularItem()) {
				notes.push(...Zotero.Items.get(item.getNotes()));
			}
			else if (item.isAttachment() && item.parentItemID) {
				let parent = Zotero.Items.get(item.parentItemID);
				notes.push(...Zotero.Items.get(parent.getNotes()));
			}
		}
		return [...new Set(notes)];
	},

	async syncSelected(window) {
		let items = window.ZoteroPane.getSelectedItems();
		this.log(`menu: sync clicked, ${items.length} item(s) selected`);
		let notes = this._collectNotes(items);
		if (!notes.length) {
			this.notify("대상 없음", "하위 노트가 있는 아이템이나 노트를 선택하세요.");
			return;
		}
		for (let note of notes) {
			try {
				await this.syncNote(note, { manual: true });
			}
			catch (e) {
				this.log(`sync error: ${e}\n${e.stack || ""}`);
				this.notify("오류", String(e.message || e), 10000);
			}
		}
	},

	/** 대응표에 다듬기 완료 표시가 있는가(0.5.0 이후 다듬기를 거친 노트) */
	async isPolished(note) {
		let m = await this.state.loadMapping(note);
		return !!(m && m.polished);
	},

	/** 번역이 끝나지 않았거나(진행 줄이 남음) 실패한 구간이 있는 노트인가 */
	async isBroken(note) {
		let html = note.getNote();
		if (/<em>⏳ |\[구간 \d+ 번역 실패/.test(html)) return true;
		let m = await this.state.loadMapping(note);
		return !!(m && m.complete === false);
	},

	/**
	 * 메뉴 하나로 번역과 다듬기를 처리한다.
	 * - 노트를 직접 골랐으면: 그 노트를 다듬는다(이미 다듬었으면 확인 후).
	 * - 논문을 골랐으면: 번역 노트가 없으면 번역(설정이 켜져 있으면 다듬기 포함),
	 *   아직 안 다듬은 번역 노트가 있으면 그 노트를 다듬고, 모두 다듬었으면 새로 번역할지 묻는다.
	 */
	async translateSelected(window) {
		let items = window.ZoteroPane.getSelectedItems();
		this.log(`menu: translate/polish clicked, ${items.length} item(s) selected`);
		if (window.document.getElementById("hm-menu-translate")?.dataset.mode === "stop" && this._run) {
			this.stopTranslation();
			return;
		}
		let directNotes = items.filter(i => i.isNote() && i.parentItemID);
		let parents = new Set();
		// 끝나지 않은 번역 노트를 직접 고른 경우는 다듬기가 아니라 이어서 번역
		for (let n of [...directNotes]) {
			let parent = Zotero.Items.get(n.parentItemID);
			if ((await this.unfinishedNote(parent))?.id !== n.id) continue;
			parents.add(parent);
			directNotes.splice(directNotes.indexOf(n), 1);
		}
		for (let item of items) {
			if (item.isRegularItem()) parents.add(item);
			else if (item.isAttachment() && item.parentItemID) parents.add(Zotero.Items.get(item.parentItemID));
		}
		if (!parents.size && !directNotes.length) {
			this.notify("대상 없음", "논문 아이템(또는 그 PDF/노트)을 선택한 뒤 실행하세요.");
			return;
		}
		let toPolish = [];
		for (let note of directNotes) {
			if (await this.isPolished(note)
				&& !window.confirm("이 노트는 이미 다듬었습니다. 한 번 더 다듬을까요?")) continue;
			toPolish.push(note);
		}
		let toTranslate = [];
		let toResume = new Set();
		for (let parent of parents) {
			if (this._run?.parentID === parent.id) {
				this.notify("이미 번역 중", "위쪽 빨간 버튼으로 중단할 수 있습니다.");
				continue;
			}
			if (await this.unfinishedNote(parent)) {
				toTranslate.push(parent);
				toResume.add(parent);
				continue;
			}
			let notes = Zotero.Items.get(parent.getNotes()).filter(n => n.hasTag(this.TAG));
			if (!notes.length) { toTranslate.push(parent); continue; }
			// 끝나지 않았거나 실패한 구간이 남은 노트는 다듬기 대상이 아니라 다시 번역할 대상
			let broken = [];
			for (let n of notes) if (await this.isBroken(n)) broken.push(n);
			if (broken.length === notes.length) {
				if (window.confirm(`"${parent.getField("title").slice(0, 60)}"의 번역 노트는 끝나지 않았거나 실패한 구간이 있습니다. 새로 번역할까요? (기존 노트는 그대로 둡니다)`)) {
					toTranslate.push(parent);
				}
				continue;
			}
			let raw = [];
			for (let n of notes) if (!broken.includes(n) && !directNotes.includes(n) && !(await this.isPolished(n))) raw.push(n);
			if (raw.length) { toPolish.push(...raw); continue; }
			if (window.confirm(`"${parent.getField("title").slice(0, 60)}"에는 이미 번역 노트가 있습니다. 새로 하나 더 번역할까요? (쪽 범위는 다음 창에서 고릅니다)`)) {
				toTranslate.push(parent);
			}
		}
		if (toPolish.length) await this.polishNotes(toPolish);
		await this.startTranslations(window, toTranslate.map(parent => ({ parent, resume: toResume.has(parent) })));
	},

	// ---- 번역 시작 창: 쪽 범위 · 빠른 번역 · 예상 시간과 비용
	/**
	 * "45-80, 120" 같은 쪽 범위를 읽는다(PDF 파일의 쪽 순서, 1부터).
	 * @returns {{pages: Set<number>|null, text: string}} pages는 0부터 센 쪽, null이면 전체
	 */
	parseRange(text, total) {
		let s = String(text || "").normalize("NFKC").replace(/쪽|페이지|pp?\./gi, "").replace(/[~–—−〜]/g, "-").trim();
		if (!s) return { pages: null, text: "" };
		let pages = new Set();
		for (let part of s.split(",").map(x => x.trim()).filter(Boolean)) {
			let m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
			if (!m) throw new Error(`"${part}"을(를) 읽을 수 없습니다. 45-80 또는 1-20, 45-80처럼 적어 주세요.`);
			let a = Number(m[1]), b = Number(m[2] || m[1]);
			if (a > b) [a, b] = [b, a];
			if (a < 1 || b > total) throw new Error(`이 PDF는 1~${total}쪽까지 있습니다.`);
			for (let i = a; i <= b; i++) pages.add(i - 1);
		}
		if (!pages.size) throw new Error("쪽 번호를 적어 주세요. 예: 45-80");
		if (pages.size === total) return { pages: null, text: "" };
		let list = [...pages].sort((a, b) => a - b);
		let out = [];
		for (let i = 0; i < list.length; i++) {
			let from = list[i];
			while (list[i + 1] === list[i] + 1) i++;
			out.push(from === list[i] ? `${from + 1}` : `${from + 1}-${list[i] + 1}`);
		}
		return { pages, text: out.join(", ") };
	},

	chunksFor(pages, range) {
		let { pages: only } = this.parseRange(range, pages.length);
		return this.pdfText.chunkParagraphs(this.pdfText.toParagraphs(pages, only), 3500);
	},

	/** 100만 토큰당 달러 [입력, 출력]. 2026-12 공식 가격 */
	PRICES: {
		"gpt-6.2-sol": [2, 10],
		"claude-opus-5-5": [4, 20],
		"claude-sonnet-5-5": [2, 10],
		"claude-haiku-5-5": [0.1, 0.5],
	},

	/**
	 * 기록이 없을 때 쓰는 대략값: 원문 1자당 출력 토큰(생각 포함) 보통/빠른 번역/다듬기, 초당 출력 토큰.
	 * Sol은 실제 논문 한 편(6만 4천 자, 2구간 동시, 12분)에 맞췄고 나머지는 어림값이다.
	 */
	GUESS: {
		"gpt-6.2-sol": { out: 1.1, fast: 0.6, polish: 0.5, tps: 70 },
		"claude-opus-5-5": { out: 1.2, fast: 0.9, polish: 0.85, tps: 60 },
		"claude-sonnet-5-5": { out: 1.6, fast: 0.95, polish: 0.85, tps: 80 },
		"claude-haiku-5-5": { out: 1.3, fast: 0.9, polish: 0.85, tps: 150 },
	},

	priceOf(model) {
		let k = Object.keys(this.PRICES).find(x => String(model || "").startsWith(x));
		return k ? this.PRICES[k] : null;
	},

	/** 응답 하나의 비용(달러). 가격을 모르는 모델이면 NaN */
	costOf(model, usage) {
		let price = this.priceOf(model);
		if (!price || !usage) return NaN;
		let input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
		return (input * price[0] + (usage.output_tokens || 0) * price[1]) / 1e6;
	},

	/** 기록을 나누는 기준: 시간과 비용을 바꾸는 설정 조합 */
	statsKey(fast) {
		return [this.claude.mainModel(), fast ? "fast" : "normal", this.pref("polish") ? this.claude.polishModel() : "nopolish"].join("|");
	},

	statsFile() {
		return this.paths.join(this.state.dir(), "speed.json");
	},

	/** 끝난 구간의 실제 시간·비용을 모은다(이 컴퓨터에만 저장, 글 내용은 담지 않는다) */
	async recordStats(key, { chars, ms, cost }) {
		if (!(chars > 0) || !(ms > 0) || ms > 900000 || !Number.isFinite(cost)) return; // 절전 등으로 튄 값은 버린다
		this._statsChain = (this._statsChain || Promise.resolve()).then(async () => {
			let all = await this.state.readJSON(this.statsFile(), {});
			let s = all[key] || { n: 0, chars: 0, ms: 0, cost: 0 };
			if (s.chars > 400000) for (let k of ["chars", "ms", "cost"]) s[k] /= 2; // 최근 기록에 더 무게를 둔다
			s.n++; s.chars += chars; s.ms += ms; s.cost += cost;
			all[key] = s;
			await this.state.writeJSONSafe(this.statsFile(), all);
		}).catch(e => this.log(`recordStats: ${e}`));
		return this._statsChain;
	},

	/**
	 * @param {number[]} sizes 번역할 구간들의 원문 글자 수
	 * @returns {{minutes:[number,number], cost:[number,number]|null, measured:boolean}}
	 */
	estimate(sizes, fast, stats) {
		let chars = sizes.reduce((a, b) => a + b, 0);
		let width = Math.max(1, Math.min(8, Number(this.pref("concurrency")) || 4, sizes.length || 1));
		const guess = (isFast) => {
			let main = this.claude.mainModel(), pol = this.pref("polish") ? this.claude.polishModel() : null;
			let g = this.GUESS[main] || this.GUESS["claude-opus-5-5"], gp = this.GUESS[pol] || this.GUESS["claude-sonnet-5-5"];
			let out = chars * (isFast ? g.fast : g.out);
			let ms = (out / g.tps) * 1000;
			let cost = this.costOf(main, { input_tokens: sizes.length * 1900 + chars * 0.3, output_tokens: out });
			if (pol) {
				ms += ((chars * gp.polish) / gp.tps) * 1000;
				cost += this.costOf(pol, { input_tokens: sizes.length * 700 + chars * gp.polish, output_tokens: chars * gp.polish });
			}
			return { ms, cost };
		};
		const past = (isFast) => {
			let s = stats?.[this.statsKey(isFast)];
			return s && s.n >= 5 ? { ms: (s.ms / s.chars) * chars, cost: (s.cost / s.chars) * chars } : null;
		};
		let { ms, cost } = guess(fast);
		let lo = 0.6, hi = 1.7, measured = false;
		let own = past(fast), other = own ? null : past(!fast);
		if (own) [ms, cost, lo, hi, measured] = [own.ms, own.cost, 0.8, 1.3, true];
		else if (other) {
			// 보통/빠른 번역 중 한쪽 기록만 있으면 어림 비율로 환산한다
			let g = guess(!fast);
			[ms, cost, lo, hi] = [other.ms * (ms / g.ms), other.cost * (cost / g.cost), 0.7, 1.5];
		}
		let min = ms / width / 60000;
		return { minutes: [min * lo, min * hi], cost: Number.isFinite(cost) ? [cost * lo, cost * hi] : null, measured };
	},

	estimateText({ minutes, cost }) {
		const time = (m) => {
			m = Math.max(1, m < 10 ? Math.round(m) : Math.round(m / 5) * 5);
			return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ""}`;
		};
		const usd = (c) => (c < 0.01 ? "$0.01" : c < 10 ? `$${c.toFixed(2)}` : `$${Math.round(c)}`);
		const span = (f, [a, b]) => (f(a) === f(b) ? f(a) : `${f(a)}~${f(b)}`.replace(/^(\d+)분~(\d+분)$/, "$1~$2"));
		return `약 ${span(time, minutes)}${cost ? ` · 약 ${span(usd, cost)}` : ""}`;
	},

	/** 이어서 할 때 남은 구간들. 작업 파일이 없으면(0.6.x) 노트의 진행 표시로 어림한다 */
	async remainingChunks(parent, chunks) {
		let job = await this.loadJob(parent);
		if (job && job.total === chunks.length) {
			return chunks.filter((_, i) => (i >= job.next && !job.pending[i]) || job.failed.includes(i));
		}
		let note = await this.unfinishedNote(parent);
		let m = note && note.getNote().match(/⏳[^<]*?(\d+)\/(\d+) 구간/);
		return m ? chunks.slice(Math.round((chunks.length * m[1]) / m[2])) : chunks;
	},

	/** 이어서 할 작업의 쪽 범위. 작업 파일이 지워졌어도 대응표에서 되찾는다 */
	async savedRange(parent) {
		let job = await this.loadJob(parent);
		if (job) return job.range || "";
		let note = await this.unfinishedNote(parent);
		return (note && (await this.state.loadMapping(note))?.range) || "";
	},

	/**
	 * 번역 시작 창을 띄운다. 쪽 범위는 새로 번역하는 논문 하나일 때만 고를 수 있다.
	 * @param {Array<{parent, resume:boolean}>} targets
	 * @returns {Promise<{range:string, fast:boolean}|null>} 취소하면 null
	 */
	askStart(window, targets) {
		let doc = window.document;
		if (doc.getElementById("hm-start")) return Promise.resolve(null);
		const H = (tag, css, text) => {
			let el = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
			if (css) el.style.cssText = css;
			if (text) el.textContent = text;
			return el;
		};
		let single = targets.length === 1 ? targets[0] : null;
		let canPick = !!single && !single.resume;
		let resume = targets.every(t => t.resume);
		const DIM = "color: var(--fill-secondary, GrayText); font-size: 12px; line-height: 1.5;";

		let back = H("div", "position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.35); -moz-window-dragging: no-drag;");
		back.id = "hm-start";
		let box = H("div", "box-sizing: border-box; width: 440px; max-width: 92vw; padding: 20px 22px; border-radius: 10px; background: var(--material-background, Canvas); color: var(--fill-primary, CanvasText); box-shadow: 0 10px 40px rgba(0,0,0,.35); font-size: 13px; line-height: 1.5; display: flex; flex-direction: column; gap: 12px;");
		box.setAttribute("role", "dialog");
		box.setAttribute("aria-modal", "true");
		box.setAttribute("aria-labelledby", "hm-start-title");
		back.append(box);

		let head = H("div");
		let h = H("div", "font-size: 16px; font-weight: 600;", resume ? "이어서 번역하기" : "번역하기");
		h.id = "hm-start-title";
		let name = single ? single.parent.getField("title") : `${targets.length}편`;
		head.append(h, H("div", DIM + " overflow: hidden; text-overflow: ellipsis; white-space: nowrap;", name));
		box.append(head);

		let input = null, hint = null;
		if (canPick) {
			let row = H("div", "display: flex; flex-direction: column; gap: 4px;");
			let label = H("label", "font-weight: 600;", "번역할 쪽");
			label.setAttribute("for", "hm-start-range");
			input = H("input", "box-sizing: border-box; width: 100%; padding: 6px 8px; font-size: 13px;");
			input.id = "hm-start-range";
			input.type = "text";
			input.placeholder = "비워 두면 전체. 예: 45-80";
			hint = H("div", DIM, "");
			hint.id = "hm-start-hint";
			row.append(label, input, hint);
			box.append(row);
		}

		let fastRow = H("label", "display: flex; gap: 8px; align-items: flex-start;");
		let fast = H("input", "margin: 3px 0 0;");
		fast.type = "checkbox";
		fast.id = "hm-start-fast";
		fast.checked = !!this.pref("fast");
		let fastText = H("span");
		fastText.append(H("span", "font-weight: 600;", "빠른 번역"), H("div", DIM, "AI가 생각하는 양을 줄여 시간과 비용을 아낍니다. 어려운 문장은 번역이 조금 거칠 수 있습니다."));
		fastRow.append(fast, fastText);
		box.append(fastRow);

		let est = H("div", "padding: 10px 12px; border-radius: 8px; background: var(--fill-quinary, rgba(127,127,127,.12));");
		let estMain = H("div", "font-size: 15px; font-weight: 600;", "PDF를 읽는 중…");
		estMain.id = "hm-start-estimate";
		let estSub = H("div", DIM, "");
		est.setAttribute("aria-live", "polite");
		est.append(estMain, estSub);
		box.append(est);

		let buttons = H("div", "display: flex; justify-content: flex-end; gap: 8px;");
		let cancel = H("button", "padding: 5px 14px; font-size: 13px;", "취소");
		cancel.id = "hm-start-cancel";
		let ok = H("button", "padding: 5px 14px; font-size: 13px; font-weight: 600; border: none; border-radius: 5px; background: #2563c9; color: #fff;", resume ? "이어서 번역" : "번역 시작");
		ok.id = "hm-start-ok";
		buttons.append(cancel, ok);
		box.append(buttons);

		return new Promise((resolve) => {
			let items = null, stats = {}, range = "", timer = null, closed = false;
			const enable = (on) => { ok.disabled = !on; ok.style.opacity = on ? "1" : ".45"; };
			const close = (value) => {
				if (closed) return;
				closed = true;
				window.clearTimeout(timer);
				window.removeEventListener("keydown", onKey, true);
				back.remove();
				resolve(value);
			};
			this._closeStart = () => close(null); // 플러그인이 꺼질 때
			const problem = (msg) => { estMain.textContent = msg; estSub.textContent = ""; enable(false); };
			const refresh = () => {
				if (!items || closed) return;
				try {
					let sizes = [], pageCount = 0;
					if (canPick) {
						let pages = items[0].pages;
						let r = this.parseRange(input.value, pages.length);
						range = r.text;
						pageCount = r.pages ? r.pages.size : pages.length;
						items[0].todo = this.chunksFor(pages, range);
						let at = r.pages ? Math.min(...r.pages) : -1;
						let first = at >= 0 ? pages[at].text.replace(/\s+/g, " ").trim().slice(0, 60) : "";
						let printed = at >= 0 && pages[at].label !== String(at + 1) ? ` (인쇄된 번호 ${pages[at].label})` : "";
						hint.textContent = at < 0
							? `전체 ${pages.length}쪽. 책에 인쇄된 번호가 아니라 PDF 파일의 쪽 순서로 적습니다.`
							: `${at + 1}쪽${printed} 첫 부분: ${first || "(글자 없음)"}…`;
					}
					for (let it of items) sizes.push(...it.todo.map(c => c.reduce((n, p) => n + p.text.length, 0)));
					if (!sizes.length) {
						problem("번역할 글자를 찾지 못했습니다");
						estSub.textContent = "스캔한 PDF라면 먼저 OCR(문자 인식)을 해 주세요.";
						return;
					}
					let e = this.estimate(sizes, fast.checked, stats);
					estMain.textContent = this.estimateText(e);
					let model = this.claude.mainModel();
					estSub.textContent = `${resume ? "남은 " : ""}${pageCount ? `${pageCount}쪽, ` : ""}${sizes.length}구간 · ${model}${e.cost ? "" : " (가격 정보 없음)"}. `
						+ (e.measured ? "이 컴퓨터에서 번역한 기록으로 계산했습니다." : "대략 계산한 값입니다. 번역할수록 정확해집니다.");
					enable(true);
				}
				catch (err) { problem(String(err.message || err)); }
			};
			const submit = () => {
				window.clearTimeout(timer);
				refresh(); // 막 고친 쪽 범위를 반영
				if (ok.disabled || !items) return;
				this.setPref("fast", fast.checked);
				close({ range, fast: fast.checked });
			};
			const onKey = (ev) => {
				if (ev.key === "Escape") close(null);
				else if (ev.key === "Enter" && ev.target !== cancel && !ev.isComposing) submit();
				else if (ev.key === "Tab") {
					let order = [input, fast, cancel, ok].filter(x => x && !x.disabled);
					let i = order.indexOf(doc.activeElement);
					order[(i + (ev.shiftKey ? -1 : 1) + order.length) % order.length].focus();
				}
				else { ev.stopPropagation(); return; } // 조테로 단축키가 뒤에서 눌리지 않게
				ev.preventDefault();
				ev.stopPropagation();
			};
			window.addEventListener("keydown", onKey, true);
			cancel.addEventListener("click", () => close(null));
			ok.addEventListener("click", submit);
			fast.addEventListener("change", refresh);
			input?.addEventListener("input", () => {
				window.clearTimeout(timer);
				timer = window.setTimeout(refresh, 300);
			});
			enable(false);
			doc.documentElement.append(back);
			(input || ok).focus();

			(async () => {
				let list = [];
				for (let t of targets) {
					let pdf = await this.findPDF(t.parent);
					if (!pdf) {
						if (single) throw new Error("이 항목에 PDF 첨부가 없습니다.");
						continue; // 여러 편이면 있는 것만
					}
					let pages = await this.pdfText.getPages(pdf);
					let chunks = this.chunksFor(pages, t.resume ? await this.savedRange(t.parent) : "");
					list.push({ pages, todo: t.resume ? await this.remainingChunks(t.parent, chunks) : chunks });
				}
				if (!list.length) throw new Error("PDF 첨부가 없습니다.");
				stats = await this.state.readJSON(this.statsFile(), {});
				items = list;
				refresh();
			})().catch((e) => {
				this.log(`askStart: ${e}`);
				if (!closed) problem(String(e.message || e));
			});
		});
	},

	/** 우클릭 → 쪽 골라 번역하기: 이미 번역 노트가 있어도 다른 쪽을 새 노트로 번역한다 */
	async translatePages(window) {
		let [parent] = this.parentsOf(window.ZoteroPane.getSelectedItems());
		if (!parent) return;
		if (this._run?.parentID === parent.id || await this.unfinishedNote(parent)) {
			this.notify("끝나지 않은 번역이 있습니다", "먼저 \"이어서 번역하기\"로 끝내거나, 그 노트를 지운 뒤 다시 하세요.");
			return;
		}
		await this.startTranslations(window, [{ parent, resume: false }]);
	},

	/** 시작 창에서 확인을 받고 차례로 번역한다 */
	async startTranslations(window, targets) {
		if (!targets.length) return;
		let opts = await this.askStart(window, targets);
		if (!opts) return;
		for (let { parent, resume } of targets) {
			try {
				let res = await this.translateItem(parent, { resume, ...opts });
				if (res.status === "nomatch" && window.confirm(`"${parent.getField("title").slice(0, 60)}"의 번역을 이어 붙일 자리를 찾지 못했습니다(PDF가 바뀌었을 수 있습니다). 처음부터 새로 번역할까요? (기존 노트는 그대로 둡니다)`)) {
					res = await this.translateItem(parent, opts);
				}
				if (res.status === "stopped" || res.status === "skipped") break;
			}
			catch (e) {
				this.log(`translate error: ${e}\n${e.stack || ""}`);
				this.notify("번역 오류", String(e.message || e), 10000);
			}
		}
	},

	// ------------------------------------------------------------- helpers
	async findPDF(parent) {
		for (let id of parent.getAttachments()) {
			let att = Zotero.Items.get(id);
			if (att && att.isPDFAttachment() && await att.getFilePathAsync()) {
				return att;
			}
		}
		return null;
	},

	// ------------------------------------------------ 1) note → PDF annotations
	async syncNote(note, { manual }) {
		if (this._running.has(note.id)) return;
		this._running.add(note.id);
		try {
			await this._syncNote(note, { manual });
		}
		finally {
			this._running.delete(note.id);
		}
	},

	async _syncNote(note, { manual }) {
		let parent = Zotero.Items.get(note.parentItemID);
		let pdf = await this.findPDF(parent);
		if (!pdf) {
			if (manual) this.notify("PDF 없음", "상위 아이템에 PDF 첨부가 없습니다.");
			return;
		}

		let highlights = this.noteParser.extract(note.getNote());
		let state = await this.state.loadNote(note);
		state.pdfKey = pdf.key;

		// 노트에서 사라진 하이라이트 → (옵션) 주석 삭제
		let current = new Set(highlights.map(h => h.hash));
		if (this.pref("removeOrphans")) {
			for (let [hash, annKey] of Object.entries(state.done)) {
				if (current.has(hash)) continue;
				let ann = Zotero.Items.getByLibraryAndKey(pdf.libraryID, annKey);
				if (ann) await ann.eraseTx();
				delete state.done[hash];
			}
		}

		let pending = highlights.filter(h => !state.done[h.hash] && !state.failed?.[h.hash]);
		if (manual) {
			// 수동 실행 때는 이전에 실패한 것도 다시 시도
			pending = highlights.filter(h => !state.done[h.hash]);
		}
		if (!pending.length) {
			if (manual) this.notify("변경 없음", `새 하이라이트가 없습니다. (총 ${highlights.length}개)`);
			await this.state.saveNote(note, state);
			return;
		}

		this.notify("매칭 중", `하이라이트 ${pending.length}개의 원문 위치를 찾습니다…`, 4000);
		let pages = await this.pdfText.getPages(pdf);
		let mapping = await this.state.loadMapping(note);

		// 1단계: 하이라이트 텍스트 자체가 PDF에 있으면(원문 언어 노트) Claude 없이 바로
		let located = [];
		let needClaude = [];
		for (let h of pending) {
			// 힌트 페이지부터 찾는다 — 짧은 영문 구절은 문서 여러 곳에 있을 수 있다
			let direct = this.matcher.findInDocument(pages, h.text, this.claude.hintPage(h, mapping));
			if (direct) located.push({ hash: h.hash, pageIndex: direct.pageIndex, quote: h.text, direct });
			else needClaude.push(h);
		}

		// 2단계: Claude로 원문 문장 찾기
		if (needClaude.length) {
			let results = await this.claude.locate(needClaude, pages, mapping);
			located.push(...results);
		}

		let color = this.pref("color") || "#ffd400";
		let useNoteColor = this.pref("useNoteColor");
		let commentMode = this.pref("commentMode");
		let ok = 0;
		let fail = [];
		state.failed = state.failed || {};

		for (let loc of located) {
			let h = pending.find(x => x.hash === loc.hash);
			if (!h) continue;
			if (!loc.quote) {
				fail.push(h.text);
				state.failed[h.hash] = { reason: "not-found", at: Date.now() };
				continue;
			}
			let match = loc.direct || this.matcher.findInDocument(pages, loc.quote, loc.pageIndex);
			if (!match) {
				fail.push(h.text);
				state.failed[h.hash] = { reason: "no-rects", quote: loc.quote, at: Date.now() };
				continue;
			}
			let comment = commentMode === "translation" ? h.text : "";
			let annKey = await this.annotator.create(pdf, pages[match.pageIndex], match, {
				text: loc.quote,
				comment,
				color: (useNoteColor && h.color) || color,
			});
			state.done[h.hash] = annKey;
			delete state.failed[h.hash];
			ok++;
		}

		await this.state.saveNote(note, state);
		let msg = `주석 ${ok}개 생성`;
		if (fail.length) msg += `, 못 찾음 ${fail.length}개:\n• ` + fail.map(t => t.slice(0, 40)).join("\n• ");
		this.notify("완료", msg, fail.length ? 12000 : 5000);
	},

	// ---------------------------------------------- 2) PDF → translation note
	/** 노트 머리에 쓸 서지정보 */
	paperMeta(parent) {
		let creators = [];
		try {
			for (let c of parent.getCreatorsJSON()) {
				if (c.creatorType && c.creatorType !== "author") continue;
				creators.push(c.name || [c.firstName, c.lastName].filter(Boolean).join(" "));
			}
		}
		catch (e) { /* ignore */ }
		let date = parent.getField("date") || "";
		let year = (date.match(/\d{4}/) || [""])[0];
		return {
			authors: creators.join(", "),
			year,
			journal: parent.getField("publicationTitle") || "",
			doi: (parent.getField("DOI") || "").replace(/^https?:\/\/(dx\.)?doi\.org\//i, ""),
		};
	},

	/** **굵게** 표기를 strong으로 바꾸며 이스케이프 */
	inline(text) {
		return this.escape(String(text ?? "")).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
	},

	/**
	 * Claude가 돌려준 구조 블록 하나를 노트 HTML로 만든다.
	 * leaves: noteParser가 세는 leaf 블록(p/li/h/td/th)들의 텍스트, 문서 순서대로(대응표 인덱스와 맞춤).
	 */
	renderBlock(b) {
		const I = (t) => this.inline(t);
		let leaves = [];
		let html = "";
		let items = Array.isArray(b.items) ? b.items.map(x => String(x ?? "")).filter(x => x.trim()) : [];
		switch (b.type) {
			case "skip":
				return null;
			case "h1": case "h2": case "h3": {
				if (!b.text) return null;
				html = `<${b.type}>${I(b.text)}</${b.type}>`;
				leaves.push(b.text);
				break;
			}
			case "ul": case "ol": {
				if (!items.length) return null;
				html = `<${b.type}>\n${items.map(x => `<li>${I(x)}</li>`).join("\n")}\n</${b.type}>`;
				leaves.push(...items);
				break;
			}
			case "quote": {
				if (!b.text) return null;
				html = `<blockquote>\n<p>${I(b.text)}</p>\n</blockquote>`;
				leaves.push(b.text);
				break;
			}
			case "table": {
				let header = Array.isArray(b.header) ? b.header.map(x => String(x ?? "")) : [];
				let rows = Array.isArray(b.rows) ? b.rows.filter(Array.isArray).map(r => r.map(x => String(x ?? ""))) : [];
				if (!header.length && !rows.length) return null;
				let parts = [];
				if (b.caption) { parts.push(`<h2>${I(b.caption)}</h2>`); leaves.push(b.caption); }
				let trs = [];
				if (header.length) {
					trs.push(`<tr>${header.map(x => `<th><p>${I(x)}</p></th>`).join("")}</tr>`);
					leaves.push(...header);
				}
				for (let r of rows) {
					trs.push(`<tr>${r.map(x => `<td><p>${I(x)}</p></td>`).join("")}</tr>`);
					leaves.push(...r);
				}
				parts.push(`<table>\n<tbody>\n${trs.join("\n")}\n</tbody>\n</table>`);
				if (b.note) { parts.push(`<p><em>${I(b.note)}</em></p>`); leaves.push(b.note); }
				html = parts.join("\n");
				break;
			}
			case "figure": {
				let parts = [];
				if (b.caption) { parts.push(`<h2>${I(b.caption)}</h2>`); leaves.push(b.caption); }
				if (items.length) { parts.push(`<ul>\n${items.map(x => `<li>${I(x)}</li>`).join("\n")}\n</ul>`); leaves.push(...items); }
				else if (b.text) { parts.push(`<p>${I(b.text)}</p>`); leaves.push(b.text); }
				if (!parts.length) return null;
				html = parts.join("\n");
				break;
			}
			default: {
				if (!b.text) return null;
				html = `<p>${I(b.text)}</p>`;
				leaves.push(b.text);
			}
		}
		return { html, leaves };
	},

	/**
	 * 번역은 한 번에 하나만 돌린다(자동 번역이 여러 PDF에 동시에 걸리면 API 호출이 몰려
	 * 429·타임아웃으로 구간이 빠지던 문제). 메뉴·자동·서버 엔드포인트 모두 이 줄을 탄다.
	 * @returns {Promise<{status: "done"|"stopped"|"skipped"|"nomatch"|"nopdf", failed?: number}>}
	 */
	translateItem(parent, opts = {}) {
		let gen = this._queueGen;
		let run = () => (gen === this._queueGen ? this._translateItem(parent, opts) : { status: "skipped" });
		let p = (this._translateQueue || Promise.resolve()).then(run, run);
		this._translateQueue = p.catch(() => {});
		return p;
	},

	/** 노트 하나에 담을 최대 HTML 길이. 넘으면 다음 부(2부, 3부…) 노트로 나눈다(긴 노트는 느려지고 동기화가 거부될 수 있다) */
	PART_MAX: 150000,

	LEAF: "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre",

	progressHTML(msg) {
		return `<p><em>⏳ ${this.escape(msg)}</em></p>`;
	},

	failText(i, e) {
		return `[구간 ${i + 1} 번역 실패: ${String(e?.message || e).replace(/\s+/g, " ").slice(0, 200)}]`;
	},

	/** 노트 HTML을 DOM으로. root는 블록이 붙는 요소(편집기가 감싼 div가 있으면 그 안) */
	parseNote(html) {
		let doc = new (this.win().DOMParser)().parseFromString(html, "text/html");
		let root = doc.body;
		if (root.children.length === 1 && root.firstElementChild.hasAttribute("data-schema-version")) root = root.firstElementChild;
		return { doc, root };
	},

	leavesOf(root) {
		return [...root.querySelectorAll(this.LEAF)].filter(el => !el.querySelector(this.LEAF));
	},

	rootHTML(root) {
		return (root.tagName === "BODY" ? root.innerHTML : root.outerHTML).trim();
	},

	/** 진행 상황 줄(⏳)을 지운다 */
	stripProgress(root) {
		for (let el of this.leavesOf(root)) {
			if (el.tagName === "P" && el.textContent.trim().startsWith("⏳")) el.remove();
		}
	},

	renderChunk(blocks, i, failed) {
		let html = [];
		let entries = [];
		for (let b of blocks || []) {
			let r = this.renderBlock(b);
			if (!r) continue;
			html.push(r.html);
			for (let leaf of r.leaves) {
				let en = { page: b.page, src: b.src, koHash: this.hash(this.noteParser.normalize(leaf)), chunk: i };
				if (failed) en.failed = true;
				entries.push(en);
			}
		}
		return { html: html.join("\n"), entries };
	},

	/** 새 번역 노트(n부)를 만든다 */
	async createPart(parent, n, msg, range = "") {
		let mark = range ? `[${range}쪽] ` : ""; // 노트 목록에서 어느 쪽 번역인지 보이게 맨 앞에 둔다
		let lang = this.pref("targetLang") || "한국어";
		let title = parent.getField("title");
		let head;
		if (n === 1) {
			let meta = this.paperMeta(parent);
			head = [
				`<p><em>${mark}Highlight Mirror가 ${this.claude.provider(this.claude.mainModel()).label} API로 만든 개인 연구용 번역입니다. 하이라이트하면 원문 PDF에 같은 자리로 주석이 달립니다.</em></p>`,
				`<p>${this.escape(meta.authors ? meta.authors + " " : "")}${meta.year ? `(${meta.year}) ` : ""}“${this.escape(title)}” ${range ? `PDF ${range}쪽` : "전문"} ${lang} 번역. 원문의 절 구성·표·그림·목록·인용을 유지하고, 인용문헌의 저자명과 서지정보는 원문 표기를 둔다.</p>`,
			];
			if (meta.journal) head.push(`<p>게재지: ${this.escape(meta.journal)}${meta.year ? ` (${meta.year})` : ""}</p>`);
			if (meta.doi) head.push(`<p>DOI: <a href="https://doi.org/${this.escape(meta.doi)}">https://doi.org/${this.escape(meta.doi)}</a></p>`);
		}
		else {
			head = [`<p><em>${mark}${n}부 — “${this.escape(title)}” ${lang} 번역 (${n - 1}부에서 이어짐)</em></p>`];
		}
		let note = new Zotero.Item("note");
		note.libraryID = parent.libraryID;
		note.parentID = parent.id;
		note.setNote(head.join("\n") + "\n" + this.progressHTML(msg));
		note.addTag(this.TAG);
		await note.saveTx();
		return { note, headBlocks: head.length }; // headBlocks: noteParser가 세는 머리 블록 수
	},

	// ---- 이어서 번역하기: 작업 파일 job-<lib>-<parent key>.json
	noteByKey(parent, key) {
		let note = Zotero.Items.getByLibraryAndKey(parent.libraryID, key);
		return note && !note.deleted && note.isNote() ? note : null;
	},

	/** 저장된 작업. 노트가 하나라도 지워졌으면 없는 것으로 본다 */
	async loadJob(parent) {
		let job = await this.state.readJSON(this.state.file("job", parent), null);
		if (!job || job.version !== 1 || !Array.isArray(job.parts) || !job.parts.length) return null;
		return job.parts.every(key => this.noteByKey(parent, key)) ? job : null;
	},

	async saveJob(parent, job) {
		job.updated = new Date().toISOString();
		await this.state.writeJSONSafe(this.state.file("job", parent), job);
	},

	async dropJob(parent) {
		await this.io.remove(this.state.file("job", parent), { ignoreAbsent: true });
	},

	/** 이어서 번역할 노트. 작업 파일이 없으면(0.6.1 이하) 가장 최근 번역 노트가 미완성인지 본다 */
	async unfinishedNote(parent) {
		let job = await this.loadJob(parent);
		if (job) return this.noteByKey(parent, job.parts[job.parts.length - 1]);
		let notes = Zotero.Items.get(parent.getNotes()).filter(n => !n.deleted && n.hasTag(this.TAG));
		notes.sort((a, b) => (a.dateAdded < b.dateAdded ? 1 : -1));
		return notes.length && await this.isBroken(notes[0]) ? notes[0] : null;
	},

	/**
	 * 작업 파일로, 없으면(0.6.1 이하에서 끊긴 노트) 노트와 대응표로 어디까지 번역했는지 되찾는다.
	 * 대응표에 기록된 곳까지만 믿고, 그 뒤에 남은 블록은 지우고 다시 번역한다.
	 * @returns 작업 객체, 이어 붙일 자리를 못 찾으면 null
	 */
	async adoptJob(parent, pdf, chunks, sig) {
		let job = await this.loadJob(parent);
		if (job && job.sig === sig && job.total === chunks.length && job.pdfKey === pdf.key) {
			// 노트는 저장됐는데 대응표가 저장되기 전에 꺼졌으면 그 구간이 두 번 들어가므로 걷어 낸다
			let last = this.noteByKey(parent, job.parts[job.parts.length - 1]);
			let map = await this.state.loadMapping(last);
			let { root } = this.parseNote(last.getNote());
			this.stripProgress(root);
			if (map && await this.trimBeyondMap(last, root, map)) {
				last.setNote(this.rootHTML(root) + "\n" + this.progressHTML(`이어서 번역하는 중… ${job.next}/${job.total} 구간 완료`));
				await last.saveTx();
			}
			return job;
		}

		let note = await this.unfinishedNote(parent);
		if (!note) return null;
		let html = note.getNote();
		let m = await this.state.loadMapping(note);
		if (m && m.pdfKey && m.pdfKey !== pdf.key) return null;
		let oldTotal = Number((html.match(/⏳[^<]*?\d+\/(\d+) 구간/) || [])[1]) || 0;
		let { root } = this.parseNote(html);
		this.stripProgress(root);
		let leaves = this.leavesOf(root);
		if (!m) m = { pdfKey: pdf.key, headBlocks: leaves.length, paragraphs: [] };
		if (!Array.isArray(m.paragraphs)) m.paragraphs = [];
		let entries = m.paragraphs;
		let headBlocks = m.headBlocks ?? 2;

		let next = 0;
		if (m.complete) next = chunks.length;
		else if (entries.length) {
			let at = -1;
			for (let k = entries.length - 1; k >= 0 && k > entries.length - 40 && at < 0; k--) at = this.chunkOfSource(chunks, entries[k]);
			if (at < 0) return null;
			// 나누는 방식이 그때와 다르면 마지막 구간이 덜 번역됐을 수 있으므로 그 구간부터 다시 한다
			next = oldTotal && oldTotal !== chunks.length ? at : at + 1;
		}
		let failed = [];
		leaves.forEach((el, k) => {
			let hit = el.textContent.trim().match(/^\[구간 (\d+) 번역 실패/);
			let en = entries[k - headBlocks];
			if (!hit || !en) return;
			let i = Number(hit[1]) - 1;
			if (i >= chunks.length || this.chunkOfSource([chunks[i]], en) !== 0) return;
			Object.assign(en, { chunk: i, failed: true });
			failed.push(i);
		});
		if (m.complete && !failed.length) return null;
		await this.trimBeyondMap(note, root, m); // 끊기는 순간 노트에만 적힌 것
		m.complete = false;
		note.setNote(this.rootHTML(root) + "\n" + this.progressHTML(`이어서 번역하는 중… ${next}/${chunks.length} 구간 완료`));
		await note.saveTx();
		await this.state.saveMapping(note, m);
		this.log(`adopted unfinished note ${note.key}: next=${next}/${chunks.length}, failed=[${failed.map(i => i + 1)}]`);
		return { version: 1, pdfKey: pdf.key, sig, total: chunks.length, next, failed, pending: {}, raw: {}, parts: [note.key], polishFailed: false };
	},

	/**
	 * 대응표의 마지막 블록보다 뒤에 있는 블록을 지운다(대응표에 없는 것은 다시 번역해 붙인다).
	 * 읽는 중에 문단을 나누거나 지웠을 수 있으므로 개수가 아니라 마지막 블록의 글로 자리를 찾고,
	 * 못 찾으면 건드리지 않는다. 사용자가 끝에 적은 글일 수도 있어 지우기 전에 노트를 백업한다.
	 * @returns {Promise<boolean>} 지웠는가
	 */
	async trimBeyondMap(note, root, map) {
		let leaves = this.leavesOf(root);
		let entries = map.paragraphs || [];
		let end = map.headBlocks ?? 2;
		if (entries.length) {
			let hashes = leaves.map(el => this.hash(this.noteParser.normalize(el.textContent)));
			const find = (n) => { // 마지막 n개가 나란히 있는 곳(짧은 표 칸이 우연히 같은 경우를 피한다)
				let want = entries.slice(-n).map(en => en.koHash);
				for (let i = leaves.length - n; i >= 0; i--) if (want.every((h, k) => hashes[i + k] === h)) return i + n;
				return -1;
			};
			end = find(Math.min(3, entries.length));
			if (end < 0) end = find(1);
			if (end < 0) return false;
		}
		let extra = leaves.slice(end).filter(el => el.textContent.trim());
		if (!extra.length) return false;
		let stamp = new Date().toISOString().replace(/[:.]/g, "-");
		await this.io.writeUTF8(this.paths.join(this.state.dir(), `backup-${note.libraryID}-${note.key}-${stamp}.html`), note.getNote());
		for (let el of extra) {
			let up = el.parentElement;
			el.remove();
			while (up && up !== root && !up.textContent.trim()) {
				let q = up.parentElement;
				up.remove();
				up = q;
			}
		}
		this.log(`trimmed ${extra.length} block(s) not in the map from note ${note.key}`);
		return true;
	},

	/** 대응표 항목의 원문 첫 단어들이 어느 구간의 것인지. 여러 곳이면 앞쪽(빠뜨리는 것보다 겹치는 편이 낫다) */
	chunkOfSource(chunks, entry) {
		let want = String(entry?.src || "").split(/\s+/).filter(Boolean).slice(0, 12);
		if (!want.length) return -1;
		return chunks.findIndex(c => c.some((p) => {
			if (p.page !== entry.page) return false;
			let have = p.text.split(/\s+/).filter(Boolean).slice(0, 12);
			let n = Math.min(have.length, want.length);
			return n > 0 && (n >= 3 || have.length === want.length) && have.slice(0, n).every((w, j) => w === want[j]);
		}));
	},

	// ---- 실행 중인 번역과 중단
	/** 지금 번역을 멈춘다. 대기 중이던 다른 논문도 함께 취소한다. 끝난 구간은 저장되어 이어서 할 수 있다 */
	stopTranslation(reason = "") {
		this._queueGen++;
		let run = this._run;
		if (!run || run.stop) return false;
		run.stop = true;
		run.reason = reason;
		for (let cancel of [...run.cancels]) {
			try { cancel(); }
			catch (e) { /* 이미 끝난 요청 */ }
		}
		run.cancels.clear();
		this.updateRunUI();
		return true;
	},

	updateRunUI() {
		let run = this._run;
		for (let win of this._windows) {
			let btn = win.document?.getElementById("hm-stop-button");
			if (!btn) continue;
			btn.hidden = !run;
			if (!run) continue;
			btn.disabled = run.stop;
			btn.textContent = run.stop ? "중단하는 중…" : `■ 번역 중단${run.total ? ` ${run.done}/${run.total}` : ""}`;
			btn.title = `${run.title}\n여기까지 저장하고 멈춥니다. 나중에 우클릭 → 이어서 번역하기`;
		}
	},

	etaText(run) {
		if (run.fresh < 4) return "";
		let min = Math.ceil(((Date.now() - run.started) / run.fresh) * (run.total - run.done) / 60000);
		return min >= 60 ? `, 약 ${Math.floor(min / 60)}시간 ${min % 60}분 남음` : `, 약 ${min}분 남음`;
	},

	async _translateItem(parent, { pages, resume = false, range = "", fast } = {}) {
		let pdf = await this.findPDF(parent);
		if (!pdf) {
			this.notify("PDF 없음", "선택한 아이템에 PDF 첨부가 없습니다.");
			return { status: "nopdf" };
		}
		let title = parent.getField("title");
		let run = this._run = { parentID: parent.id, title, stop: false, reason: "", cancels: new Set(), done: 0, total: 0, fresh: 0, started: Date.now() };
		this.updateRunUI();
		let pw = null;
		try {
			// 1) 노트를 먼저 만들어 바로 보이게 한다(이어서 할 때는 있던 노트를 쓴다)
			if (resume) range = await this.savedRange(parent);
			let first = resume ? null : await this.createPart(parent, 1, "원문 PDF 텍스트를 읽는 중…", range);
			pages = pages || await this.pdfText.getPages(pdf);
			let chunks = this.chunksFor(pages, range);
			let sig = this.hash(chunks.map(c => c.map(p => p.text).join("\n")).join("\n\n"));
			if (run.dead) return { status: "stopped" };
			if (!chunks.length) {
				if (first) await first.note.eraseTx(); // 방금 만든 빈 노트
				throw new Error("PDF에서 글자를 찾지 못했습니다. 스캔한 PDF라면 먼저 OCR(문자 인식)을 해 주세요.");
			}
			let job;
			if (resume) {
				job = await this.adoptJob(parent, pdf, chunks, sig);
				if (!job) return { status: "nomatch" };
			}
			else {
				job = { version: 1, pdfKey: pdf.key, sig, total: chunks.length, next: 0, failed: [], pending: {}, raw: {}, parts: [first.note.key], polishFailed: false };
				await this.state.saveMapping(first.note, { pdfKey: pdf.key, headBlocks: first.headBlocks, paragraphs: [], complete: false, range });
			}
			job.range = range;
			run.fast = job.fast = !!(fast ?? job.fast ?? this.pref("fast"));
			run.statsKey = this.statsKey(run.fast);
			await this.saveJob(parent, job);
			run.total = job.total;
			run.done = job.next + Object.keys(job.pending).length;
			run.started = Date.now();

			pw = new Zotero.ProgressWindow({ closeOnClick: true });
			pw.changeHeadline("Highlight Mirror: 번역 중");
			let line = new pw.ItemProgress(null, `${title}`);
			pw.show();
			const progress = () => {
				line.setProgress(Math.round((run.done / (run.total || 1)) * 100));
				line.setText(`${run.done}/${run.total} 구간 완료 (${title.slice(0, 40)})`);
				this.updateRunUI();
			};
			progress();

			await this.runJob(parent, job, chunks, run, progress);
			if (run.dead) return { status: "stopped" };
			if (run.stop) {
				this.notify("번역 중단됨", `${run.reason ? run.reason + "\n" : ""}${run.done}/${run.total} 구간까지 저장했습니다. 우클릭 → "이어서 번역하기"로 계속할 수 있습니다.`, 12000);
				return { status: "stopped" };
			}
			let n = job.failed.length;
			this.notify("번역 노트 완성", `${job.total}구간${job.parts.length > 1 ? `, 노트 ${job.parts.length}개` : ""}${n ? `, 실패 ${n}구간(우클릭 → 이어서 번역하기로 다시 시도)` : ""}`);
			return { status: "done", failed: n };
		}
		finally {
			if (this._run === run) this._run = null;
			if (!run.dead) {
				this.updateRunUI();
				if (pw) pw.startCloseTimer(2000);
			}
		}
	},

	/** 구간 하나: 번역 → 재검수 → 다듬기. 도중에 멈추면 1차 번역을 job.raw에 남겨 다음에 거기서 잇는다 */
	async translateOne(i, job, chunks, run, opts) {
		// 이 구간의 요청 비용만 따로 세는 얇은 사본(stop·cancels 등은 원래 run을 그대로 본다)
		let meter = Object.assign(Object.create(run), { cost: 0 });
		let began = Date.now();
		let whole = !job.raw[i];
		let blocks = await this._translateOne(i, job, chunks, meter, opts);
		if (whole && !run.dead) {
			await this.recordStats(run.statsKey, { chars: chunks[i].reduce((n, p) => n + p.text.length, 0), ms: Date.now() - began, cost: meter.cost });
		}
		return blocks;
	},

	async _translateOne(i, job, chunks, run, { lang, title }) {
		let ctx = this.pdfText.chunkContext(chunks, i);
		let blocks = job.raw[i];
		if (!blocks) {
			blocks = await this.claude.translateChunk(chunks[i], { lang, title, run, ...ctx });
			job.raw[i] = blocks;
		}
		const halt = () => { if (run.stop) throw new Error("stopped"); };
		halt();
		if (this.pref("recheck")) {
			// 증상이 있는 구간만 원문과 다시 대조해 고친다(비용은 그 구간 번역 1회분)
			let problems = this.suspicious(blocks);
			if (problems.length) {
				this.log(`recheck chunk ${i + 1}: ${problems.map(p => `#${p.index + 1} ${p.reason}`).join("; ")}`);
				try {
					blocks = await this.claude.reviewChunk(chunks[i], blocks, { lang, title, problems, run, ...ctx });
					let left = this.suspicious(blocks);
					if (left.length) this.log(`recheck chunk ${i + 1}: still ${left.map(p => `#${p.index + 1} ${p.reason}`).join("; ")}`);
				}
				catch (e) {
					halt();
					this.log(`recheck chunk ${i + 1} failed, keeping first pass: ${e}`);
				}
			}
		}
		if (this.pref("polish")) {
			try {
				blocks = await this.polishBlocks(blocks, run);
				if (blocks.failedBatches) {
					halt();
					job.polishFailed = true;
				}
			}
			catch (e) {
				halt();
				job.polishFailed = true;
				this.log(`polish chunk ${i + 1} failed, keeping raw translation: ${e}`);
			}
		}
		delete job.raw[i];
		return [...blocks];
	},

	async runJob(parent, job, chunks, run, progress) {
		let opts = { lang: this.pref("targetLang") || "한국어", title: parent.getField("title") };
		let chain = Promise.resolve();
		// 여러 구간이 동시에 끝나도 노트 저장은 한 번에 하나씩
		const save = (tail, last) => {
			chain = chain.catch(() => {}).then(() => (run.dead ? null : this.flushJob(parent, job, tail, last)));
			return chain;
		};
		let todo = [];
		for (let i = job.next; i < job.total; i++) if (!job.pending[i]) todo.push(i);
		let badStreak = 0;
		const worker = async () => {
			while (!run.stop && todo.length) {
				let i = todo.shift();
				try {
					job.pending[i] = await this.translateOne(i, job, chunks, run, opts);
					badStreak = 0;
				}
				catch (e) {
					if (run.stop) return;
					this.log(`translate chunk ${i + 1} failed: ${e}`);
					if (e.fatal) { // 키·잔액 문제는 나머지 구간도 똑같이 실패한다
						this.stopTranslation(e.message);
						return;
					}
					if (!job.failed.includes(i)) job.failed.push(i);
					job.pending[i] = [{ type: "p", page: chunks[i][0].page, src: chunks[i][0].text.split(/\s+/).slice(0, 12).join(" "), text: this.failText(i, e) }];
					if (++badStreak >= 3) this.stopTranslation(`연속으로 실패해 멈췄습니다: ${e.message || e}`); // 인터넷 끊김 등
				}
				run.done++;
				run.fresh++;
				progress();
				await save(`번역 중… ${run.done}/${run.total} 구간 완료${this.etaText(run)}`);
			}
		};
		let width = Math.max(1, Math.min(8, Number(this.pref("concurrency")) || 4));
		try {
			await Promise.all(Array.from({ length: width }, worker));
			if (!run.stop) await save(`마무리하는 중… ${run.done}/${run.total} 구간 완료`); // 다시 하기 전에 실패 표시까지 모두 노트에 올린다
			for (let i of [...job.failed]) { // 실패한 구간은 마지막에 한 번 더
				if (run.stop) break;
				try {
					let blocks = await this.translateOne(i, job, chunks, run, opts);
					await this.replaceFailed(parent, job, i, blocks);
					job.failed = job.failed.filter(x => x !== i);
					await this.saveJob(parent, job);
				}
				catch (e) {
					if (run.stop) break;
					this.log(`retry chunk ${i + 1} failed: ${e}`);
					if (e.fatal) this.stopTranslation(e.message);
				}
			}
		}
		catch (e) {
			// 저장 실패(노트를 지운 경우 등): 남은 요청을 끊고 알린다
			this.stopTranslation(String(e.message || e));
			throw e;
		}
		if (run.dead) return;
		if (run.stop) {
			await save(`번역 중단됨 — ${run.done}/${run.total} 구간 완료. 이 논문을 우클릭 → "이어서 번역하기"를 누르면 여기서부터 계속합니다.${run.reason ? ` (${run.reason})` : ""}`);
			return;
		}
		let left = [...job.failed].sort((a, b) => a - b).map(i => i + 1);
		await save(left.length ? `구간 ${left.join(", ")} 번역 실패. 우클릭 → "이어서 번역하기"를 누르면 그 구간만 다시 번역합니다.` : "", true);
		if (!left.length) await this.dropJob(parent);
	},

	/**
	 * 완료된 구간을 순서대로 지금 노트 끝에 덧붙이고 작업 파일을 저장한다.
	 * 매번 노트의 현재 내용을 읽어 붙이므로 번역 중에 친 하이라이트도 남는다.
	 */
	async flushJob(parent, job, tail, last = false) {
		const open = async () => {
			let note = this.noteByKey(parent, job.parts[job.parts.length - 1]);
			if (!note) throw new Error("번역 노트가 삭제되어 번역을 멈췄습니다.");
			let map = await this.state.loadMapping(note) || { pdfKey: job.pdfKey, headBlocks: 2, paragraphs: [] };
			let { root } = this.parseNote(note.getNote());
			this.stripProgress(root);
			return { note, map, root };
		};
		const store = async ({ note, map, root }, extra) => {
			if (map.complete && this.pref("polish") && !job.polishFailed) map.polished = new Date().toISOString();
			note.setNote(this.rootHTML(root) + (extra ? "\n" + extra : ""));
			await note.saveTx();
			await this.state.saveMapping(note, map);
		};
		let cur = await open();
		while (job.next < job.total && job.pending[job.next]) {
			let i = job.next;
			// 지난번에 노트까지는 적혔는데 작업 파일이 저장되기 전에 꺼졌으면 다시 붙이지 않는다
			if (!cur.map.paragraphs.some(en => en.chunk === i)) {
				let { html, entries } = this.renderChunk(job.pending[i], i, job.failed.includes(i));
				if (cur.map.paragraphs.length && cur.root.innerHTML.length + html.length > this.PART_MAX) {
					let n = job.parts.length + 1;
					cur.map.complete = true;
					await store(cur, `<p><em>➡ ${n}부 노트로 이어집니다.</em></p>`);
					let part = await this.createPart(parent, n, "번역 중…", job.range);
					await this.state.saveMapping(part.note, { pdfKey: job.pdfKey, headBlocks: part.headBlocks, paragraphs: [], complete: false, range: job.range || "" });
					job.parts.push(part.note.key);
					await this.saveJob(parent, job);
					cur = await open();
				}
				if (html) cur.root.insertAdjacentHTML("beforeend", "\n" + html);
				cur.map.paragraphs.push(...entries);
			}
			delete job.pending[i];
			job.next++;
		}
		cur.map.complete = !!last;
		await store(cur, tail ? this.progressHTML(tail) : "");
		await this.saveJob(parent, job);
	},

	/** 노트에 남은 "[구간 n 번역 실패…]" 자리를 새 번역으로 바꾸고 대응표도 맞춘다 */
	async replaceFailed(parent, job, i, blocks) {
		for (let key of job.parts) {
			let note = this.noteByKey(parent, key);
			let map = note && await this.state.loadMapping(note);
			let at = map ? map.paragraphs.findIndex(en => en.chunk === i && en.failed) : -1;
			if (at < 0) continue;
			let { root } = this.parseNote(note.getNote());
			let el = this.leavesOf(root).find(x => x.textContent.trim().startsWith(`[구간 ${i + 1} 번역 실패`));
			if (!el) throw new Error("실패 표시가 노트에서 지워져 넣을 자리를 찾지 못했습니다.");
			let { html, entries } = this.renderChunk(blocks, i, false);
			if (html) el.insertAdjacentHTML("afterend", html);
			el.remove();
			map.paragraphs.splice(at, 1, ...entries);
			note.setNote(this.rootHTML(root));
			await note.saveTx();
			await this.state.saveMapping(note, map);
			return;
		}
		throw new Error("실패한 구간의 자리를 찾지 못했습니다.");
	},

	/** 시작할 때 끊긴 번역이 있으면 알려 준다(업데이트·종료로 끊긴 경우) */
	async noticeUnfinished() {
		let s = new Zotero.Search();
		s.libraryID = Zotero.Libraries.userLibraryID;
		s.addCondition("tag", "is", this.TAG);
		s.addCondition("itemType", "is", "note");
		let notes = await Zotero.Items.getAsync(await s.search());
		await Zotero.Items.loadDataTypes(notes, ["note"]);
		let open = notes.filter(n => !n.deleted && n.parentItemID && /<em>⏳ (번역 중…|원문 PDF|이어서|마무리)/.test(n.getNote()));
		if (!open.length || this._run) return 0;
		let title = Zotero.Items.get(open[0].parentItemID)?.getField("title") || "";
		this.notify("끝나지 않은 번역이 있습니다", `${title.slice(0, 60)}${open.length > 1 ? ` 외 ${open.length - 1}건` : ""}\n논문을 우클릭 → "이어서 번역하기"를 누르면 멈춘 곳부터 계속합니다.`, 15000);
		return open.length;
	},

	/**
	 * 1차 번역 블록에서 재검수가 필요한 증상을 찾는다.
	 * 말줄임표·소문자 영문으로 시작(반쪽 문장), 대괄호 안 한글(지어낸 말), 문장 미종결 단락.
	 * @returns {Array<{index:number, reason:string}>}
	 */
	suspicious(blocks) {
		const END = /[.!?。…"”’'」』)\]:]$/;
		let out = [];
		blocks.forEach((b, i) => {
			let texts = [];
			if (typeof b.text === "string") texts.push(b.text);
			if (Array.isArray(b.items)) texts.push(...b.items.map(x => String(x ?? "")));
			for (let t of texts) {
				t = t.trim();
				if (!t) continue;
				if (/^(…|⋯|\.{3})/.test(t)) out.push({ index: i, reason: "starts with an ellipsis (second half of a sentence)" });
				else if (/^\p{Ll}/u.test(t)) out.push({ index: i, reason: "starts mid-sentence with a lowercase English word" });
				else if (/\[[^\]\n]*\p{Script=Hangul}[^\]\n]*\]/u.test(t)) out.push({ index: i, reason: "contains bracketed words not in the source" });
				else if (b.type === "p" && t.length > 60 && !END.test(t)) out.push({ index: i, reason: "ends mid-sentence" });
			}
		});
		return out;
	},

	// ------------------------------------------- 3) 2차 편집 패스(문단 나누기·핵심 볼드)
	/**
	 * 편집 패스 결과 검증. ** 와 공백을 빼고 이어 붙인 글자가 원래 단락과 정확히 같을 때만 받아들인다.
	 * 문장 중간에서 끊긴 조각은 다음 조각과 다시 합치고, 짝이 안 맞는 ** 는 그 조각에서 지운다.
	 * @returns {string[]|null} 바뀐 것이 없거나 검증 실패면 null
	 */
	polishCheck(orig, parts) {
		const bare = (s) => String(s).replace(/\*\*/g, "").replace(/\s+/g, "");
		if (!Array.isArray(parts)) return null;
		parts = parts.map(p => String(p ?? "").trim()).filter(Boolean);
		if (!parts.length || bare(parts.join("")) !== bare(orig)) return null;
		parts = parts.map(p => ((p.match(/\*\*/g) || []).length % 2 ? p.replace(/\*\*/g, "") : p));
		let merged = [];
		for (let p of parts) {
			let prev = merged[merged.length - 1];
			let prevEnd = prev && prev.replace(/\*\*/g, "").trim();
			if (prev && !/[.?!…。"”’'」』)\]]$/.test(prevEnd)) merged[merged.length - 1] = prev + " " + p;
			else merged.push(p);
		}
		if (merged.length === 1 && merged[0] === String(orig).trim()) return null;
		return merged;
	},

	/** 편집 대상 단락으로 볼 만한가: 너무 짧거나 정형 문구는 건드리지 않는다. */
	polishable(text) {
		let t = String(text ?? "");
		return t.length >= 60 && !/^주요어:|^원문의 참고문헌 목록은|^\[구간 \d+ 번역 실패/.test(t);
	},

	/** 단락 묶음을 약 6,000자 배치로 나눠 편집 패스를 돌린다(2개 동시). */
	async polishTexts(texts, run) {
		let batches = [];
		let cur = [];
		let len = 0;
		texts.forEach((t, i) => {
			if (len + t.length > 6000 && cur.length) { batches.push(cur); cur = []; len = 0; }
			cur.push(i);
			len += t.length;
		});
		if (cur.length) batches.push(cur);
		let out = new Array(texts.length).fill(null);
		out.failedBatches = 0;
		let next = 0;
		const worker = async () => {
			while (next < batches.length) {
				let b = batches[next++];
				try {
					let res = await this.claude.polishParagraphs(b.map(i => texts[i]), run);
					b.forEach((i, k) => { out[i] = res[k]; });
				}
				catch (e) {
					out.failedBatches++;
					this.log(`polish batch failed: ${e}`);
				}
			}
		};
		await Promise.all([worker(), worker()]);
		return out;
	},

	/**
	 * 새 번역 구간의 블록에 편집 패스를 적용한다. 나뉜 단락은 원래 블록의 page/src를 물려받아
	 * 대응표(하이라이트 → 원문 힌트)가 그대로 맞는다. 실패하면 1차 번역을 그대로 둔다.
	 */
	async polishBlocks(blocks, run) {
		let idx = [];
		blocks.forEach((b, i) => { if (b && b.type === "p" && this.polishable(b.text)) idx.push(i); });
		if (!idx.length) return blocks;
		let res = await this.polishTexts(idx.map(i => blocks[i].text), run);
		let out = [];
		let pos = new Map(idx.map((i, k) => [i, k]));
		blocks.forEach((b, i) => {
			let parts = pos.has(i) ? res[pos.get(i)] : null;
			if (parts) for (let t of parts) out.push(Object.assign({}, b, { text: t }));
			else out.push(b);
		});
		let changed = res.filter(Boolean).length;
		this.log(`polish: ${changed}/${idx.length} paragraphs reformatted`);
		out.failedBatches = res.failedBatches;
		return out;
	},

	/**
	 * 이미 있는 번역 노트를 다듬는다. 하이라이트·링크 등 다른 서식이 있는 단락은 건드리지 않고,
	 * 덮어쓰기 전에 원래 HTML을 상태 폴더에 백업한다.
	 */
	async polishNote(note) {
		let html = note.getNote();
		let doc = new (this.win().DOMParser)().parseFromString(html, "text/html");
		const LEAF = "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre";
		let leaves = [...doc.body.querySelectorAll(LEAF)].filter(el => !el.querySelector(LEAF));
		let mapping = await this.state.loadMapping(note);
		let headBlocks = mapping?.headBlocks ?? 2;

		let cands = [];
		leaves.forEach((el, leafIndex) => {
			if (leafIndex < headBlocks || el.tagName !== "P" || el.closest("li, td, th, blockquote")) return;
			let clone = el.cloneNode(true);
			for (let s of [...clone.querySelectorAll("strong, b")]) {
				if (s.querySelector("*")) return;
				s.replaceWith(doc.createTextNode(`**${s.textContent}**`));
			}
			if (clone.querySelector("*")) return; // 하이라이트 span·링크·기울임 등이 남아 있으면 건너뜀
			let text = clone.textContent.replace(/\s+/g, " ").trim();
			if (this.polishable(text)) cands.push({ el, leafIndex, text });
		});
		const markPolished = async () => {
			let m = mapping || {};
			m.polished = new Date().toISOString();
			await this.state.saveMapping(note, m);
		};
		if (!cands.length) { await markPolished(); return { paragraphs: 0, changed: 0 }; }

		let res = await this.polishTexts(cands.map(c => c.text));
		let splits = new Map();
		cands.forEach((c, k) => {
			let parts = res[k];
			if (!parts) return;
			let frag = doc.createDocumentFragment();
			parts.forEach((t, j) => {
				let p = doc.createElement("p");
				p.innerHTML = this.inline(t);
				if (j) frag.append(doc.createTextNode("\n"));
				frag.append(p);
			});
			c.el.replaceWith(frag);
			splits.set(c.leafIndex, parts.length);
		});
		let changed = splits.size;
		if (!changed) {
			if (!res.failedBatches) await markPolished();
			return { paragraphs: cands.length, changed: 0, failedBatches: res.failedBatches };
		}

		await this.state.ensureDir();
		let stamp = new Date().toISOString().replace(/[:.]/g, "-");
		let backup = this.paths.join(this.state.dir(), `backup-${note.libraryID}-${note.key}-${stamp}.html`);
		await this.io.writeUTF8(backup, html);

		if (mapping && Array.isArray(mapping.paragraphs)) {
			let paras = [];
			mapping.paragraphs.forEach((entry, j) => {
				let k = splits.get(j + headBlocks) || 1;
				for (let n = 0; n < k; n++) paras.push(entry);
			});
			mapping.paragraphs = paras;
		}
		if (mapping) mapping.polished = res.failedBatches ? undefined : new Date().toISOString();
		if (mapping) await this.state.saveMapping(note, mapping);
		else if (!res.failedBatches) await markPolished();
		note.setNote(doc.body.innerHTML);
		await note.saveTx();
		this.log(`polishNote ${note.key}: ${changed}/${cands.length} paragraphs, backup ${backup}`);
		return { paragraphs: cands.length, changed, backup, failedBatches: res.failedBatches };
	},

	async polishNotes(notes) {
		if (!this.claude.keyFor(this.claude.polishModel())) {
			this.notify("API 키 없음", "설정 → Highlight Mirror에서 고른 모델의 API 키를 입력하세요.");
			return;
		}
		let pw = new Zotero.ProgressWindow({ closeOnClick: false });
		pw.changeHeadline("Highlight Mirror: 번역 노트 다듬는 중");
		let line = new pw.ItemProgress(null, `${notes.length}개 노트`);
		pw.show();
		let total = 0;
		for (let [i, note] of notes.entries()) {
			try {
				let r = await this.polishNote(note);
				total += r.changed;
			}
			catch (e) {
				this.log(`polish error: ${e}\n${e.stack || ""}`);
				this.notify("오류", String(e.message || e), 10000);
			}
			line.setProgress(Math.round(((i + 1) / notes.length) * 100));
		}
		line.setText(`${notes.length}개 노트, 단락 ${total}개 다듬음`);
		pw.startCloseTimer(4000);
	},

	escape(s) {
		return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	},

	hash(str) {
		// djb2 — 상태 파일 키로만 쓰이므로 짧고 안정적이면 충분
		let h = 5381;
		for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
		return (h >>> 0).toString(36);
	},

	// =================================================================== noteParser
	noteParser: {
		BLOCKS: new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "DIV", "TD", "TH", "PRE"]),

		normalize(s) {
			return String(s).replace(/\s+/g, " ").trim();
		},

		isHighlight(el) {
			if (!el || el.nodeType !== 1) return false;
			if (el.tagName === "MARK") return true;
			let st = (el.getAttribute("style") || "").replace(/\s/g, "").toLowerCase();
			return st.includes("background-color:") && !st.includes("background-color:transparent");
		},

		colorOf(el) {
			let st = el.getAttribute("style") || "";
			let m = st.match(/background-color:\s*rgba?\(([^)]+)\)/i);
			if (m) {
				let [r, g, b] = m[1].split(",").map(x => parseInt(x, 10));
				return HighlightMirror.noteParser.nearestZoteroColor(r, g, b);
			}
			let hex = st.match(/background-color:\s*(#[0-9a-f]{6})/i);
			return hex ? hex[1].toLowerCase() : null;
		},

		// Zotero 노트 에디터의 하이라이트 팔레트 → 리더 주석 색
		PALETTE: [
			[255, 212, 0, "#ffd400"], [255, 102, 102, "#ff6666"], [95, 178, 54, "#5fb236"],
			[46, 168, 229, "#2ea8e5"], [162, 138, 229, "#a28ae5"], [229, 110, 238, "#e56eee"],
			[241, 152, 55, "#f19837"], [170, 170, 170, "#aaaaaa"],
		],

		nearestZoteroColor(r, g, b) {
			let best = null;
			let bestD = Infinity;
			for (let [pr, pg, pb, hex] of this.PALETTE) {
				let d = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2;
				if (d < bestD) { bestD = d; best = hex; }
			}
			return best;
		},

		/**
		 * 노트 HTML에서 하이라이트 구간을 뽑는다.
		 * 같은 블록 안에서 연속한 하이라이트 span은 하나로 합친다(에디터가 서식 경계마다 span을 쪼개기 때문).
		 * @returns {Array<{text, color, hash, block}>}
		 */
		extract(html) {
			let DOMParser = HighlightMirror.win().DOMParser;
			let doc = new DOMParser().parseFromString(html, "text/html");
			let out = [];
			let blocks = [...doc.body.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre")];
			if (!blocks.length) blocks = [doc.body];
			let blockIndex = 0;
			for (let block of blocks) {
				if (block.querySelector("p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre")) continue; // 중첩 블록은 자식에서 처리
				let run = null;
				const flush = () => {
					if (run && this.normalize(run.text).length >= 2) {
						let text = this.normalize(run.text);
						out.push({ text, color: run.color, block: blockIndex, hash: HighlightMirror.hash(text) });
					}
					run = null;
				};
				let walker = doc.createTreeWalker(block, 1 | 4); // ELEMENT | TEXT
				let node;
				while ((node = walker.nextNode())) {
					if (node.nodeType === 3) {
						let inHL = false;
						let color = null;
						for (let p = node.parentNode; p && p !== block; p = p.parentNode) {
							if (this.isHighlight(p)) { inHL = true; color = color || this.colorOf(p); break; }
						}
						if (inHL) {
							if (!run) run = { text: "", color };
							run.text += node.nodeValue;
						}
						else if (run && /^\s*$/.test(node.nodeValue)) {
							run.text += " "; // 하이라이트 사이의 공백은 이어붙임
						}
						else {
							flush();
						}
					}
				}
				flush();
				blockIndex++;
			}
			return out;
		},
	},

	// ====================================================================== pdfText
	pdfText: {
		_lib: null,

		/** Zotero에 내장된 pdf.js 모듈을 불러온다. 성공한 경로를 로그에 남긴다. */
		async getLib() {
			if (this._lib) return this._lib;
			const url = "resource://zotero/reader/pdf/build/pdf.mjs";
			let lib = null;
			let errors = [];
			try {
				lib = ChromeUtils.importESModule(url, { global: "current" });
				HighlightMirror.log("pdf.js loaded via ChromeUtils.importESModule");
			}
			catch (e) { errors.push(`importESModule: ${e.message}`); }
			if (!lib) {
				try {
					lib = await HighlightMirror.win().eval(`import("${url}")`);
					HighlightMirror.log("pdf.js loaded via window import()");
				}
				catch (e) { errors.push(`window import(): ${e.message}`); }
			}
			if (!lib) {
				throw new Error("pdf.js를 불러올 수 없습니다.\n" + errors.join("\n"));
			}
			try {
				lib.GlobalWorkerOptions.workerSrc = "resource://zotero/reader/pdf/build/pdf.worker.mjs";
			}
			catch (e) { HighlightMirror.log(`workerSrc set failed: ${e}`); }
			this._lib = lib;
			return lib;
		},

		/**
		 * 페이지별 단어 좌표를 반환한다(캐시).
		 * 좌표계는 PDF 사용자 공간(왼쪽 아래 원점) — Zotero annotationPosition.rects와 동일.
		 * @returns {Array<{index, label, width, height, words:[{t, x0,y0,x1,y1, line}], text}>}
		 */
		async getPages(pdf) {
			let path = await pdf.getFilePathAsync();
			let stat = await HighlightMirror.io.stat(path);
			let cached = HighlightMirror._pdfCache.get(pdf.id);
			if (cached && cached.mtime === stat.lastModified) return cached.pages;

			let lib = await this.getLib();
			let data = await HighlightMirror.io.read(path);
			let doc = await lib.getDocument({
				data,
				isEvalSupported: false,
				useSystemFonts: false,
				standardFontDataUrl: "resource://zotero/reader/pdf/web/standard_fonts/",
				cMapUrl: "resource://zotero/reader/pdf/web/cmaps/",
				cMapPacked: true,
			}).promise;

			let labels = null;
			try { labels = await doc.getPageLabels(); } catch (e) { /* none */ }

			let pages = [];
			for (let i = 0; i < doc.numPages; i++) {
				let page = await doc.getPage(i + 1);
				let view = page.view; // [x0, y0, x1, y1]
				let content = await page.getTextContent();
				let words = [];
				let textParts = [];
				let lineNo = 0;
				for (let item of content.items) {
					if (!item.str) { if (item.hasEOL) lineNo++; continue; }
					let [a, b, c, d, e, f] = item.transform;
					let fontH = Math.hypot(c, d) || item.height || 10;
					let x = e - view[0];
					let y = f - view[1];
					// 한 item 안의 단어 위치는 글자 수 비례로 근사
					let str = item.str;
					let totalLen = str.length || 1;
					let re = /\S+/g;
					let m;
					while ((m = re.exec(str))) {
						let x0 = x + (item.width * m.index) / totalLen;
						let x1 = x + (item.width * (m.index + m[0].length)) / totalLen;
						words.push({
							t: m[0],
							x0: round(x0), y0: round(y - fontH * 0.22),
							x1: round(x1), y1: round(y + fontH * 0.82),
							line: lineNo,
							offset: textParts.join(" ").length,
						});
						textParts.push(m[0]);
					}
					if (item.hasEOL) lineNo++;
				}
				pages.push({
					index: i,
					label: (labels && labels[i]) || String(i + 1),
					width: view[2] - view[0],
					height: view[3] - view[1],
					words,
					text: this.joinWords(words),
				});
				page.cleanup();
			}
			await doc.destroy();
			HighlightMirror._pdfCache.set(pdf.id, { mtime: stat.lastModified, pages });
			return pages;

			function round(n) { return Math.round(n * 1000) / 1000; }
		},

		joinWords(words) {
			let out = "";
			let prevLine = -1;
			for (let w of words) {
				if (prevLine !== -1) out += w.line !== prevLine ? "\n" : " ";
				out += w.t;
				prevLine = w.line;
			}
			return out;
		},

		/** 출판사 표지(인용 안내·약관 페이지)인지 */
		isCoverPage(page) {
			let t = page.text;
			return /To cite this article|To link to this article|Full Terms & Conditions|Terms of Use|Downloaded from|This content downloaded/i.test(t)
				&& page.index === 0;
		},

		/** 페이지 위아래 가장자리 줄 수 — 머리글·꼬리글·쪽번호는 여기에만 있다 */
		EDGE_LINES: 3,

		/** 문장이 끝나는 조각인가(마침표·물음표 등, 닫는 따옴표·괄호 허용) */
		endsSentence(s) {
			return /[.!?:;]["'’”)\]]?$/.test(s);
		},

		/**
		 * 여러 페이지에 반복되는 줄(머리글·꼬리글)을 골라낸다.
		 * 본문 끝줄("et al., 2019)." 같은 짧은 줄)이 우연히 반복돼 지워지지 않도록
		 * 페이지 위아래 가장자리 줄만 센다.
		 * @returns {{drop:Set<string>, norm:Function}} 제거할 줄의 정규화 키
		 */
		runningLines(pages) {
			let count = new Map();
			let norm = s => s.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
			for (let p of pages) {
				let seen = new Set();
				let lines = p.text.split("\n").map(s => s.trim()).filter(Boolean);
				let edge = lines.filter((_, i) => i < this.EDGE_LINES || i >= lines.length - this.EDGE_LINES);
				for (let line of edge) {
					let k = norm(line);
					if (k.length < 3 || k.length > 90 || seen.has(k)) continue;
					seen.add(k);
					count.set(k, (count.get(k) || 0) + 1);
				}
			}
			let drop = new Set();
			let threshold = Math.max(3, Math.ceil(pages.length * 0.25));
			for (let [k, n] of count) if (n >= threshold) drop.add(k);
			return { drop, norm };
		},

		/**
		 * 페이지 텍스트를 단락으로 쪼갠다(문장 끝 + 짧은 줄 휴리스틱).
		 * 페이지 끝에서 문장이 안 끝났으면 버퍼를 다음 페이지로 넘겨 한 문장이 두 조각으로 갈라지지 않게 한다
		 * (갈라지면 구간 경계에 걸렸을 때 Claude가 반쪽 문장을 받아 앞뒤를 지어낸다).
		 * 단락의 page는 시작한 페이지다. only(0부터 센 쪽 번호 Set)를 주면 그 쪽만 쪼갠다.
		 */
		toParagraphs(pages, only = null) {
			let paras = [];
			let asides = []; // 페이지 아래 각주·저자 소개·저작권 줄 — 본문 흐름에서 빼서 뒤에 모은다
			let { drop, norm } = this.runningLines(pages);
			let B = this.bodyHeight(pages);
			let buf = [];
			let bufPage = 0;
			let bufSmall = false;  // 단락 첫 줄이 작은 글씨(인용 블록)인가
			let lastSmall = false; // 바로 앞 줄이 작은 글씨인가(크기 전환 감지용)
			const flush = (pageIndex) => {
				if (!buf.length) return;
				// 줄 끝 하이픈으로 갈라진 단어 이어붙이기(페이지 경계 포함)
				let para = { page: bufPage, text: buf.join(" ").replace(/-\s+(?=[a-z])/g, ""), kind: "para" };
				if (bufSmall) para.quote = true;
				paras.push(para);
				buf = [];
				bufPage = pageIndex;
			};
			for (let p of pages) {
				if (only && !only.has(p.index)) { // 고르지 않은 쪽(머리글·글자 크기 판단에는 전체 쪽을 쓴다)
					flush(p.index);
					continue;
				}
				if (this.isCoverPage(p)) continue;
				let meta = this.pageLines(p);
				let zone = this.layoutZones(meta, B);
				let pageAside = [];
				let lines = [];
				meta.forEach((m, i) => {
					let l = m.text;
					if (drop.has(norm(l))) return;
					if (/^\d{1,4}$/.test(l) && (i < this.EDGE_LINES || i >= meta.length - this.EDGE_LINES)) return;
					if (zone[i] === "furniture") return;
					if (zone[i] === "aside") pageAside.push(m);
					else lines.push(m);
				});
				if (pageAside.length) asides.push(...this.asideParagraphs(pageAside, p.index, B));
				if (!buf.length) bufPage = p.index;
				for (let i = 0; i < lines.length; i++) {
					let line = lines[i].text;
					let h = lines[i].h;
					let next = lines[i + 1] && lines[i + 1].text;
					let short = line.length < 45;
					let small = B > 0 && h < B * 0.92;
					let large = B > 0 && h > B * 1.12 && line.length > 2 && line.length < 120;
					// 제목보다 큰 글자(논문 제목·저자명): 비슷한 크기의 연속 줄을 한 제목으로 묶는다
					if (large) {
						flush(p.index);
						let last = paras[paras.length - 1];
						if (last && last.large && last.page === p.index && Math.abs(last.h - h) < h * 0.08) last.text += " " + line;
						else paras.push({ page: p.index, text: line, kind: "heading", large: true, h });
						bufPage = p.index;
						continue;
					}
					// 글자 크기가 바뀌는 곳(본문 ↔ 인용 블록)은 문장이 이어지지 않는 한 단락을 나눈다
					if (buf.length && small !== lastSmall) {
						let prev = buf[buf.length - 1];
						if (small && !this.endsSentence(prev) && prev.length < 80 && /^[A-Z]/.test(prev)
							&& (buf.length === 1 || this.endsSentence(buf[buf.length - 2]))) {
							// 문장이 끝난 뒤 본문 크기 한 줄, 그리고 바로 인용 블록: 그 한 줄은 소제목("Trading: negotiating the …")
							buf.pop();
							flush(p.index);
							paras.push({ page: p.index, text: prev, kind: "heading" });
						}
						else if (this.endsSentence(prev) || /[)’'”]$/.test(prev) || /^[A-Z`‘'"“(]/.test(line)) flush(p.index);
					}
					lastSmall = small;
					let isHeading = /^(\d+(\.\d+)*\.?\s+\S|[A-Z][A-Za-z ]{2,40}$|Abstract|References|Introduction|Conclusion)/.test(line) && short;
					// 문장이 안 끝난 채 제목 줄(사이드바 박스·절 제목)이 오면 지금까지를 미완성 단락으로 닫는다
					// — 뒤에서 reattachOrphans가 이어지는 조각을 찾아 붙인다
					if (isHeading && buf.length && !this.endsSentence(buf[buf.length - 1]) && !/[.,;:]$/.test(line)) flush(p.index);
					if (isHeading && !buf.length) {
						paras.push({ page: p.index, text: line, kind: "heading" });
						bufPage = p.index;
						continue;
					}
					if (!buf.length) { bufPage = p.index; bufSmall = small; }
					buf.push(line);
					let endsSentence = this.endsSentence(line);
					if (!next) {
						// 페이지 끝: 문장이 끝났을 때만 단락을 닫고, 아니면 다음 페이지로 이어 간다
						if (endsSentence) flush(p.index);
					}
					else if (endsSentence && (short || next.length < 45 || /^[A-Z0-9(]/.test(next) && line.length < 60 || /^\d{1,2}\.\s+\S/.test(next))) {
						flush(p.index);
					}
				}
			}
			flush(0);
			paras = paras.filter(x => x.text.length > 1);
			if (asides.length) {
				// 각주·저자 소개는 주(Notes)·참고문헌 앞에, 없으면 맨 끝에 별도 절로 둔다
				let at = paras.findIndex(x => x.kind === "heading" && /^(Notes|Endnotes|References|Bibliography|Acknowledg)/i.test(x.text));
				if (at < 0) at = paras.length;
				let head = { page: asides[0].page, text: "Page-bottom notes (footnotes and author information)", kind: "heading", synthetic: true };
				paras.splice(at, 0, head, ...asides);
			}
			return this.reattachOrphans(paras);
		},

		/** 페이지의 줄(스트림 순서)과 글자 높이·위치. p.text의 줄과 1:1로 대응한다. */
		pageLines(p) {
			let groups = [];
			for (let w of p.words) {
				let g = groups[groups.length - 1];
				if (!g || g.line !== w.line) groups.push(g = { line: w.line, words: [] });
				g.words.push(w);
			}
			return groups.map(g => {
				let hs = g.words.map(w => w.y1 - w.y0).sort((a, b) => a - b);
				return {
					text: g.words.map(w => w.t).join(" ").trim(),
					h: hs[Math.floor(hs.length / 2)],
					top: Math.max(...g.words.map(w => w.y1)),
					bottom: Math.min(...g.words.map(w => w.y0)),
					left: Math.min(...g.words.map(w => w.x0)),
				};
			}).filter(l => l.text);
		},

		/** 본문 글자 높이: 글자 수로 가중한 최빈값 */
		bodyHeight(pages) {
			let hist = new Map();
			for (let p of pages) {
				if (this.isCoverPage(p)) continue;
				for (let l of this.pageLines(p)) {
					let k = Math.round(l.h * 4) / 4;
					hist.set(k, (hist.get(k) || 0) + l.text.length);
				}
			}
			let best = 0, bestN = -1;
			for (let [k, n] of hist) if (n > bestN) { best = k; bestN = n; }
			return best;
		},

		/**
		 * 줄마다 main / furniture(맨 위 작은 글씨 머리글) / aside(맨 아래 작은 글씨 각주·저자 소개)를 정한다.
		 * pdf.js는 각주·저자 소개를 본문 사이 아무 데나 내놓으므로 위치와 글자 크기로 가려낸다.
		 * 본문 줄이 적은 페이지(주·참고문헌 쪽)는 건드리지 않는다.
		 */
		layoutZones(lines, B) {
			let zone = lines.map(() => "main");
			if (!B) return zone;
			const small = l => l.h < B * 0.92;
			let body = lines.filter(l => Math.abs(l.h - B) <= B * 0.08);
			if (body.length < 5) return zone;
			let lowest = Math.min(...body.map(l => l.bottom));
			let medianLen = body.map(l => l.text.length).sort((a, b) => a - b)[Math.floor(body.length / 2)];
			let bodyLeft = body.map(l => l.left).sort((a, b) => a - b)[Math.floor(body.length * 0.2)];

			// 아래쪽: 가장 낮은 본문 줄 밑에서 줄 간격보다 확실히 큰 틈 뒤에 오는 작은 글씨 묶음
			let below = lines.map((l, i) => ({ l, i })).filter(x => small(x.l) && x.l.top < lowest)
				.sort((a, b) => b.l.top - a.l.top);
			let prevBottom = lowest;
			for (let k = 0; k < below.length; k++) {
				if (prevBottom - below[k].l.top > B * 1.2) {
					let rest = below.slice(k);
					let lens = rest.map(x => x.l.text.length).sort((a, b) => a - b);
					// 산문 줄(각주·소개)만: 짧은 셀 조각들(표)은 본문에 두고,
					// 첫 줄을 들여 쓴 묶음(페이지 끝 인용 블록)도 본문에 둔다 — 각주 첫 줄은 본문 왼쪽 여백에서 시작한다
					if (lens[Math.floor(lens.length / 2)] >= medianLen * 0.5
						&& rest[0].l.left <= bodyLeft + B * 0.6) for (let x of rest) zone[x.i] = "aside";
					break;
				}
				prevBottom = below[k].l.bottom;
			}

			// 위쪽: 모든 큰 글씨·본문 줄보다 위, 큰 틈으로 떨어진 짧은 작은 글씨(학술지 머리글)
			let highest = Math.max(...lines.filter(l => !small(l)).map(l => l.top));
			let above = lines.map((l, i) => ({ l, i })).filter(x => small(x.l) && x.l.bottom > highest)
				.sort((a, b) => a.l.bottom - b.l.bottom);
			if (above.length && above.length <= 3 && above[0].l.bottom - highest > B * 1.2
				&& above.every(x => x.l.text.length < 100)) for (let x of above) zone[x.i] = "furniture";
			return zone;
		},

		/** 페이지 아래 작은 글씨 줄을 단락으로 묶는다(글자 크기가 바뀌거나 문장이 끝나고 새 항목이 시작될 때 나눔). */
		asideParagraphs(lines, page, B) {
			let out = [];
			let buf = [];
			let bufH = 0;
			const flush = () => {
				if (buf.length) out.push({ page, text: buf.join(" ").replace(/-\s+(?=[a-z])/g, ""), kind: "para", aside: true });
				buf = [];
			};
			lines.sort((a, b) => b.top - a.top);
			for (let l of lines) {
				let prev = buf[buf.length - 1];
				if (buf.length && (Math.abs(l.h - bufH) > B * 0.08 || this.endsSentence(prev) && /^(\d{1,2}[.)]?\s|[*†‡§¶])/.test(l.text))) flush();
				if (!buf.length) bufH = l.h;
				buf.push(l.text);
			}
			flush();
			return out;
		},

		/**
		 * 사이드바 박스·표·그림이 문장 한가운데 끼어들면 앞 반쪽은 문장이 안 끝난 채 남고
		 * 뒷 반쪽은 소문자로 시작하는 조각이 된다(예: 2쪽 "…abstract and" / 박스 / 3쪽 "detached…").
		 * 소문자로 시작하는 조각을 가까운 앞쪽의 미완성 단락에 다시 붙여 한 문장으로 만든다.
		 */
		reattachOrphans(paras, lookback = 12) {
			for (let i = 1; i < paras.length; i++) {
				let p = paras[i];
				if (p.kind !== "para" || !/^\p{Ll}/u.test(p.text)) continue;
				for (let j = i - 1; j >= Math.max(0, i - lookback); j--) {
					let h = paras[j];
					if (p.quote && j !== i - 1) break;
					// "…as he puts it:" 뒤의 소문자 조각은 인용 블록의 시작이지 끊긴 문장이 아니다
					if (/:["'’”]?$/.test(h.text) && j === i - 1) break;
					// 논문 제목·각주 묶음은 머리가 될 수 없고, 인용 블록은 인용 블록끼리만 잇는다
					if (h.large || h.synthetic || h.aside || !!h.quote !== !!p.quote) {
						if (p.quote) break; // 인용 블록 조각은 바로 앞 인용 블록에만 잇는다(소제목 너머로 건너뛰지 않음)
						continue;
					}
					// 인용 블록이 출처 괄호("(IA7)", "(Dale 1992: 393)")로 끝났으면 끝난 것이다
					if (p.quote && /\([^()]*\d[^()]*\)$/.test(h.text)) break;
					if (this.endsSentence(h.text)) continue;
					// 제목 조각은 바로 앞에 있을 때만 머리로 본다(두 줄짜리 제목, 제목으로 오인된 짧은 첫 줄).
					// 박스 안의 소제목("What this paper adds")을 건너뛰어 더 앞의 미완성 단락을 찾기 위함.
					if (h.kind === "heading" && j !== i - 1) continue;
					if (h.kind === "para" && h.text.length < 50) continue;
					h.text = (h.text + " " + p.text).replace(/-\s+(?=[a-z])/g, "");
					if (h.kind === "heading" && h.text.length > 80) h.kind = "para";
					paras.splice(i, 1);
					i--;
					break;
				}
			}
			return paras;
		},

		/**
		 * 단락을 번역 구간으로 묶는다. 구간 경계는 문장이 끝난 조각 뒤, 문장을 새로 시작하는 조각 앞에만 두고
		 * (소문자로 시작하는 조각은 앞 문장의 나머지 — 예: 사이드바 박스가 문장 중간에 끼어든 경우),
		 * 어쩔 수 없이 넘치는 조각은 hardMax(기본 2배)까지 허용한다. 절 제목 앞에서는 되도록 끊는다.
		 */
		chunkParagraphs(paras, maxChars, hardMax = maxChars * 2) {
			let chunks = [];
			let cur = [];
			let len = 0;
			const cut = () => { if (cur.length) { chunks.push(cur); cur = []; len = 0; } };
			for (let p of paras) {
				let last = cur[cur.length - 1];
				let lastDone = !last || last.kind === "heading" || this.endsSentence(last.text);
				let startsNew = p.kind === "heading" || !/^\p{Ll}/u.test(p.text);
				// 제목으로 끝나는 구간은 만들지 않는다(제목과 그 본문이 다른 구간으로 갈라짐)
				let boundary = lastDone && startsNew && !(last && last.kind === "heading" && p.kind !== "heading");
				let next = len + p.text.length;
				if (cur.length && p.kind === "heading" && len >= maxChars * 0.6 && lastDone) cut();
				// 문장 중간에서는 hardMax를 넘어도 되도록 버티고(한국어는 반쪽 번역을 다시 잇기 어렵다), 3배에서만 강제로 자른다
				else if (cur.length && next > maxChars && (boundary || next > (lastDone ? hardMax : maxChars * 3))) cut();
				cur.push(p);
				len += p.text.length;
			}
			cut();
			return chunks;
		},

		/** 구간 앞뒤 문맥(번역하지 않고 참고만): 앞 구간의 끝과 뒤 구간의 시작 */
		chunkContext(chunks, i, chars = 400) {
			let prev = chunks[i - 1];
			let next = chunks[i + 1];
			let before = prev ? prev.map(p => p.text).join(" ").slice(-chars) : "";
			let after = next ? next.map(p => p.text).join(" ").slice(0, chars) : "";
			return { before, after };
		},
	},

	// ====================================================================== matcher
	matcher: {
		/** 비교용 정규화: 소문자, 합자/따옴표/대시 통일, 영숫자만 남김 */
		key(s) {
			return String(s)
				.normalize("NFKC")
				.toLowerCase()
				.replace(/[‘’“”]/g, "'")
				.replace(/[‐-―­]/g, "-")
				.replace(/[^\p{L}\p{N}]+/gu, "");
		},

		/**
		 * 페이지 단어열에서 인용문 위치를 찾아 줄 단위 rect로 반환.
		 * @returns {{pageIndex, rects, offset, top}|null}
		 */
		findInPage(page, quote) {
			let q = this.key(quote);
			if (q.length < 3) return null;
			// 단어별 key와 누적 위치
			let keys = page.words.map(w => this.key(w.t));
			let starts = [];
			let stream = "";
			for (let k of keys) {
				starts.push(stream.length);
				stream += k;
			}
			let pos = stream.indexOf(q);
			let endPos;
			if (pos !== -1) {
				endPos = pos + q.length;
			}
			else {
				// 앞/뒤 조각으로 느슨하게 찾기 (OCR 오류, 특수문자 차이 흡수)
				let head = q.slice(0, Math.min(24, q.length));
				let tail = q.slice(-Math.min(24, q.length));
				pos = stream.indexOf(head);
				if (pos === -1) return null;
				let tailPos = stream.indexOf(tail, pos + head.length - 1);
				if (tailPos === -1 || tailPos - pos > q.length * 1.6) return null;
				endPos = tailPos + tail.length;
			}
			let first = this.wordAt(starts, pos);
			let last = this.wordAt(starts, endPos - 1);
			if (first === -1 || last === -1) return null;
			let words = page.words.slice(first, last + 1);
			return {
				pageIndex: page.index,
				rects: this.mergeRects(words),
				offset: page.words[first].offset,
				top: Math.max(...words.map(w => w.y1)),
			};
		},

		wordAt(starts, charPos) {
			// starts는 오름차순 — 이진 탐색
			let lo = 0;
			let hi = starts.length - 1;
			let ans = -1;
			while (lo <= hi) {
				let mid = (lo + hi) >> 1;
				if (starts[mid] <= charPos) { ans = mid; lo = mid + 1; }
				else hi = mid - 1;
			}
			return ans;
		},

		/** 같은 줄 단어들을 하나의 rect로 합친다 → [[x0,y0,x1,y1], ...] */
		mergeRects(words) {
			let rects = [];
			let cur = null;
			for (let w of words) {
				if (cur && w.line === cur.line) {
					cur.x0 = Math.min(cur.x0, w.x0);
					cur.x1 = Math.max(cur.x1, w.x1);
					cur.y0 = Math.min(cur.y0, w.y0);
					cur.y1 = Math.max(cur.y1, w.y1);
				}
				else {
					if (cur) rects.push([cur.x0, cur.y0, cur.x1, cur.y1]);
					cur = { ...w };
				}
			}
			if (cur) rects.push([cur.x0, cur.y0, cur.x1, cur.y1]);
			return rects;
		},

		/** 힌트 페이지 → 인접 페이지 → 전체 순으로 찾는다. */
		findInDocument(pages, quote, hintPage) {
			let order = [];
			if (Number.isInteger(hintPage) && pages[hintPage]) {
				order.push(hintPage, hintPage - 1, hintPage + 1);
			}
			for (let i = 0; i < pages.length; i++) order.push(i);
			let seen = new Set();
			for (let i of order) {
				if (i < 0 || i >= pages.length || seen.has(i)) continue;
				seen.add(i);
				let m = this.findInPage(pages[i], quote);
				if (m) return m;
			}
			return null;
		},
	},

	// ======================================================================= claude (Claude·OpenAI 공용 호출부)
	claude: {
		modelSupportsFallback(model) {
			return /^claude-(opus-5|sonnet-5-5|fable)/.test(model);
		},

		/** 재시도 간격(ms): 429·529·5xx·타임아웃·네트워크 오류일 때 */
		RETRY_DELAYS: [5000, 15000, 45000, 90000],

		/** 다시 시도할 만한 오류인가 — 상태 코드가 없으면 타임아웃·네트워크 끊김으로 본다 */
		retryable(e) {
			let status = e?.status ?? e?.xmlhttp?.status;
			if (status === 429 || status === 408 || status === 409 || (status >= 500 && status < 600)) return true;
			if (status) return false;
			return /timeout|timed out|offline|network|NS_ERROR|connection/i.test(e?.message || String(e)) || !status;
		},

		/** 모델 이름으로 어느 회사 API인지 정한다 */
		provider(model) {
			return /^claude-/.test(model) ? this.PROVIDERS.anthropic : this.PROVIDERS.openai;
		},

		PROVIDERS: {
			anthropic: { id: "anthropic", label: "Claude", keyPref: "apiKey" },
			openai: { id: "openai", label: "OpenAI", keyPref: "openaiApiKey" },
		},

		keyFor(model) {
			return (HighlightMirror.pref(this.provider(model).keyPref) || "").trim();
		},

		mainModel() {
			return HighlightMirror.pref("model") || "claude-opus-5-5";
		},

		/** 다듬기 모델. 그 회사 키가 없으면(한쪽 키만 넣은 경우) 번역 모델로 대신한다 */
		polishModel() {
			let model = HighlightMirror.pref("polishModel") || "claude-sonnet-5-5";
			return this.keyFor(model) ? model : this.mainModel();
		},

		/** OpenAI는 추론 토큰도 max_output_tokens에 포함되므로 답변 몫 위에 여유를 더한다 */
		OPENAI_REASONING_ROOM: 25000,
		OPENAI_MAX_OUTPUT: 128000,

		buildRequest({ system, user, maxTokens, model, effort, apiKey }) {
			if (this.provider(model).id === "openai") {
				let body = {
					model,
					instructions: system,
					input: user,
					max_output_tokens: Math.min(this.OPENAI_MAX_OUTPUT, maxTokens + this.OPENAI_REASONING_ROOM),
					store: false, // 논문 본문을 OpenAI 응답 보관함에 남기지 않는다
				};
				if (effort) body.reasoning = { effort };
				return {
					url: HighlightMirror.OPENAI_API_URL,
					headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
					body,
				};
			}
			let headers = {
				"Content-Type": "application/json",
				"x-api-key": apiKey,
				"anthropic-version": HighlightMirror.API_VERSION,
			};
			let body = {
				model,
				max_tokens: maxTokens,
				system,
				messages: [{ role: "user", content: user }],
			};
			if (effort) body.output_config = { effort };
			if (this.modelSupportsFallback(model)) {
				// 안전 분류기가 거부하면 같은 요청을 다른 모델로 서버에서 재시도
				headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
				body.fallbacks = "default";
			}
			return { url: HighlightMirror.API_URL, headers, body };
		},

		readResponse(res, provider) {
			const refused = (why) => new Error(`${provider.label}가 요청을 거부했습니다 (${why || "unknown"}). 더 작은 구간으로 나누어 다시 시도하세요.`);
			if (provider.id === "openai") {
				let parts = (res.output || []).filter(o => o.type === "message").flatMap(o => o.content || []);
				let refusal = parts.find(c => c.type === "refusal");
				if (refusal) throw refused(refusal.refusal);
				if (res.status === "incomplete") {
					let reason = res.incomplete_details?.reason;
					if (reason === "content_filter") throw refused(reason);
					throw new Error(`OpenAI 응답이 중간에 끊겼습니다 (${reason || "unknown"}).`);
				}
				if (res.status === "failed") {
					throw new Error(`OpenAI API 오류: ${res.error?.message || "unknown"}`);
				}
				let text = parts.filter(c => c.type === "output_text").map(c => c.text).join("");
				return { text, model: res.model, usage: res.usage };
			}
			if (res.stop_reason === "refusal") throw refused(res.stop_details?.category);
			let text = (res.content || []).filter(b => b.type === "text").map(b => b.text).join("");
			return { text, model: res.model, usage: res.usage };
		},

		/** 오류 응답 본문의 error 객체. responseType이 json이면 responseText를 읽을 때 예외가 나므로 response부터 본다 */
		errorBody(e) {
			try {
				let r = e?.xmlhttp?.response;
				if (typeof r === "string") r = JSON.parse(r);
				return r?.error || null;
			}
			catch (_) {
				return null;
			}
		},

		async request({ system, user, maxTokens = 16000, model, effort, run }) {
			model = model || this.mainModel();
			let provider = this.provider(model);
			let apiKey = this.keyFor(model);
			if (!apiKey) {
				throw Object.assign(new Error(`${provider.label} API 키가 없습니다. 설정 → Highlight Mirror에서 입력하세요.`), { fatal: true });
			}
			let { url, headers, body } = this.buildRequest({ system, user, maxTokens, model, effort, apiKey });
			let xhr;
			for (let attempt = 0; ; attempt++) {
				if (run?.stop) throw new Error("stopped");
				let cancel = null;
				try {
					xhr = await Zotero.HTTP.request("POST", url, {
						headers,
						body: JSON.stringify(body),
						responseType: "json",
						timeout: 300000,
						// Zotero는 429·5xx를 안에서 최대 1시간 재시도해 잔액 부족도 멈춘 것처럼 보인다. 재시도는 아래에서 직접 한다
						errorDelayMax: 0,
						noRetryOnThrottle: true,
						cancellerReceiver: (fn) => {
							if (!run) return;
							cancel = fn;
							run.cancels.add(fn);
						},
					});
					break;
				}
				catch (e) {
					if (run?.stop) throw new Error("stopped");
					let err = this.errorBody(e);
					let delay = this.RETRY_DELAYS[attempt];
					// OpenAI는 잔액 부족도 429로 주는데, 기다려도 풀리지 않으므로 바로 알린다
					let noCredit = err?.code === "insufficient_quota" || err?.type === "insufficient_quota";
					if (delay !== undefined && !noCredit && this.retryable(e)) {
						// 서버가 Retry-After를 주면 그만큼(최대 2분) 기다린다
						let ra = Number(e.xmlhttp?.getResponseHeader?.("retry-after"));
						if (ra > 0) delay = Math.min(ra * 1000, 120000);
						let status = e.status ?? e.xmlhttp?.status ?? "no-status";
						HighlightMirror.log(`${provider.label} API ${status}, retry ${attempt + 1}/${this.RETRY_DELAYS.length} in ${delay}ms: ${e.message || e}`);
						// 기다리는 동안에도 중단을 바로 알아차리게 짧게 나눠 쉰다
						for (let t = 0; t < delay && !run?.stop; t += 500) await Zotero.Promise.delay(Math.min(500, delay - t));
						continue;
					}
					let message = err?.message || e.message || String(e);
					// 키·권한·잔액 문제: 다른 구간도 똑같이 실패하므로 번역 전체를 멈춘다
					let fatal = noCredit || [401, 402, 403].includes(e.status ?? e.xmlhttp?.status) || /credit balance/i.test(message);
					throw Object.assign(new Error(`${provider.label} API 오류: ${message}`), { fatal });
				}
				finally {
					if (cancel) run.cancels.delete(cancel);
				}
			}
			let res = xhr.response;
			if (run) run.cost += HighlightMirror.costOf(res?.model || model, res?.usage);
			return this.readResponse(res, provider);
		},

		parseJSONArray(text) {
			let s = text.indexOf("[");
			let e = text.lastIndexOf("]");
			if (s === -1 || e === -1) throw new Error("AI 응답에서 JSON 배열을 찾지 못했습니다.");
			return JSON.parse(text.slice(s, e + 1));
		},

		/**
		 * 번역 하이라이트 → 원문 인용(verbatim) 찾기
		 * @returns {Array<{hash, pageIndex, quote}>}
		 */
		async locate(highlights, pages, mapping) {
			let docText = pages.map(p => `=== PAGE ${p.index} ===\n${p.text}`).join("\n\n");
			let items = highlights.map((h, i) => {
				let hint = this.hintFor(h, mapping);
				return `${i + 1}. ${h.text}${hint ? `\n   (hint: ${hint})` : ""}`;
			}).join("\n");

			let system = [
				"You align a researcher's reading notes with the original document.",
				"The document text below is the user's own licensed copy of a paper; the notes are the user's private translation of it.",
				"For each numbered translated passage, find the corresponding passage in the ORIGINAL document text and return it VERBATIM (copy characters exactly as they appear, including line breaks replaced by single spaces).",
				"A translated passage may correspond to a clause inside a longer sentence, or to a parenthetical; return just the corresponding span, not the whole sentence, unless the whole sentence is the match.",
				"If several translated passages come from one original sentence, return the distinct span for each.",
				"If you cannot find a match with high confidence, return null for that quote.",
				"Respond with ONLY a JSON array: [{\"id\": 1, \"page\": <PAGE number from the === PAGE n === marker>, \"quote\": \"...\" | null}, ...]",
			].join("\n");

			let user = `DOCUMENT:\n${docText}\n\nTRANSLATED PASSAGES:\n${items}`;
			let { text, usage } = await this.request({ system, user, maxTokens: 8000 });
			HighlightMirror.log(`locate usage: ${JSON.stringify(usage)}`);
			let arr = this.parseJSONArray(text);
			return arr.map((r) => {
				let h = highlights[(r.id | 0) - 1];
				if (!h) return null;
				return { hash: h.hash, pageIndex: Number.isInteger(r.page) ? r.page : null, quote: r.quote ? String(r.quote).trim() : null };
			}).filter(Boolean);
		},

		hintFor(h, mapping) {
			let p = this.hintEntry(h, mapping);
			return p ? `page ${p.page}, paragraph starting "${p.src}"` : null;
		},

		hintPage(h, mapping) {
			let p = this.hintEntry(h, mapping);
			return p && Number.isInteger(p.page) ? p.page : undefined;
		},

		hintEntry(h, mapping) {
			if (!mapping || !mapping.paragraphs) return null;
			// 번역 노트의 단락 해시가 아니라 포함 관계로 찾는 건 비용이 커서, 블록 순서 기반 근사
			return mapping.paragraphs[h.block - (mapping.headBlocks ?? 2)] || null; // 머리 블록 뒤부터 본문
		},

		/**
		 * 단락 묶음을 번역해 구조 블록 배열로 돌려준다(제목/단락/목록/인용/표/그림).
		 * 각 블록에는 원문 첫 단어들(src)과 페이지를 붙여 대응표에 쓴다.
		 * @returns {Array<{type, page, src, text?, items?, caption?, header?, rows?, note?}>}
		 */
		async translateChunk(paras, { lang, title, before = "", after = "", run }) {
			let numbered = paras.map((p, i) => `[${i + 1}] (page ${p.page}) ${p.text}`).join("\n\n");
			let context = "";
			if (before) context += `CONTEXT BEFORE (end of the previous chunk — for reference only, do NOT translate or output it):\n…${before}\n\n`;
			if (after) context += `CONTEXT AFTER (start of the next chunk — for reference only, do NOT translate or output it):\n${after}…\n\n`;
			let system = [
				`You are translating an academic paper into ${lang} for a researcher's private study notes, producing a well-structured document (as a careful human translator would), not a flat dump of sentences.`,
				"Context: the researcher legally holds this paper and reads it through a translation stored only inside their own Zotero library. This is personal, non-distributed research use; a faithful full translation is required so that each translated block can later be mapped back to the original passage.",
				"",
				"INPUT: numbered text fragments extracted from the PDF in reading order. Extraction is imperfect: a table may arrive as scattered cell fragments, a heading may be glued to the paragraph after it, several short fragments may be one list, and figure captions or bibliography entries appear as plain text.",
				"",
				"OUTPUT: ONLY a JSON array of blocks in reading order that together cover every fragment. Each block has \"ids\" (the fragment numbers it was built from, in order) and \"type\":",
				`- {"type":"h1","text"}  the paper title (translated) and top-level section headings. Write section headings as "1. 서론(Introduction)": number, ${lang} heading, then the original English in parentheses.`,
				`- {"type":"h2","text"} / {"type":"h3","text"}  subsection headings, e.g. "4.1. TCCM 프레임워크". The abstract heading is h2 "초록(Abstract)".`,
				`- {"type":"p","text"}  one paragraph, translated completely and faithfully into ${lang}; never summarize, omit, or add commentary. A keywords line becomes "주요어: …". The author line and affiliations stay as a short paragraph.`,
				`- {"type":"ul"|"ol","items":[...]}  when the source enumerates items (bulleted, numbered, "(1) … (2) …", or a run of short parallel fragments). A sentence that enumerates three or more parallel named items or questions (e.g. who/when/where/how…, the three "A"s, selection criteria) is also rendered as a list, with the introducing sentence as the preceding paragraph. Use "ol" when the order or numbering matters.`,
				`- {"type":"quote","text"}  a set-off direct quotation (block quote). Inline quotations stay inside the paragraph with their quotation marks.`,
				`- {"type":"table","caption":"표 N. …","header":[...],"rows":[[...],...],"note":"…"}  rebuild a real table from the cell fragments: translate cell text, keep names/numbers/journal titles verbatim, one array per row with the same column count as the header. If some cells are too garbled to recover, rebuild what is reliable and say what was abridged in "note" (optional).`,
				`- {"type":"figure","caption":"그림 N. …","items":[...]}  a figure: translate the caption and list in "items" the figure's content that is visible in the text (box labels, steps, arrows). If nothing beyond the caption is available, give only the caption.`,
				`- {"type":"skip"}  for text not worth keeping: running headers/footers, page numbers, "To cite this article", submission/acceptance dates, copyright or licence lines, and individual bibliography entries.`,
				"",
				"Rules:",
				"- Keep author names, in-text citations (e.g. Paul & Benito, 2018), acronyms, framework names, variable names and numbers exactly as in the source.",
				`- On the first use of a key technical term, put the original English in parentheses after the ${lang} term, e.g. 체계적 문헌고찰(systematic literature review).`,
				"- Use **double asterisks** to bold a term that is bolded or being defined in the source (e.g. **이론(Theory)**은 …).",
				"- Reference list: when the bibliography begins, emit its heading as h1 \"참고문헌(References)\" followed by ONE paragraph: \"원문의 참고문헌 목록은 서지정보의 정확성을 위해 번역하지 않고 원문 표기를 유지한다.\" — then skip every entry. If the fragments are all bibliography entries (the list began in an earlier chunk), skip them all.",
				"- Author biographies, acknowledgements and disclosure statements are translated as normal sections.",
				"- A fragment that starts mid-sentence (lowercase) continues the nearest earlier fragment that ended mid-sentence — a sidebar box, table or figure was extracted in between. Join the two halves into ONE paragraph (its \"ids\" may then be non-adjacent, e.g. [3, 9]) and place the intervening box after it; never start a paragraph with an ellipsis.",
				"- If a fragment begins or ends mid-sentence and its other half is not in this chunk, translate exactly what is there (the rest belongs to a neighbouring chunk); use the CONTEXT passages only to understand the sentence. Never invent or bracket missing words.",
				"- Never output anything before or after the JSON array. Escape quotes inside strings. No HTML or Markdown other than ** for bold.",
			].join("\n");
			let user = `Paper: ${title}\n\n${context}FRAGMENTS TO TRANSLATE:\n${numbered}`;
			let { text, usage } = await this.request({ system, user, run, effort: run?.fast ? "low" : undefined, maxTokens: 24000 });
			HighlightMirror.log(`translate usage: ${JSON.stringify(usage)}`);
			return this.attachSources(this.parseJSONArray(text), paras);
		},

		/** Claude가 돌려준 블록에 원문 첫 단어들(src)과 페이지를 붙인다(대응표용). */
		attachSources(arr, paras) {
			let out = [];
			for (let b of arr) {
				if (!b || typeof b !== "object") continue;
				let ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map(x => (x | 0) - 1).filter(i => i >= 0 && i < paras.length);
				let p = paras[ids.length ? ids[0] : 0];
				let src = (ids.length ? ids.map(i => paras[i].text).join(" ") : String(b.text || "")).split(/\s+/).slice(0, 12).join(" ");
				out.push(Object.assign({}, b, { type: String(b.type || "p"), page: p.page, src }));
			}
			return out;
		},

		/**
		 * 재검수: 증상이 발견된 구간의 1차 번역 블록을 원문 조각과 함께 다시 보내 고친다.
		 * 반쪽 문장 합치기, 지어낸 대괄호 삭제, 빠진 문장 복원만 하고 나머지는 그대로 두게 한다.
		 * @param {Array<{index, reason}>} problems suspicious()가 찾은 증상
		 * @returns 교정된 블록 배열(원문 대응 포함). 결과가 비거나 크게 줄면 예외.
		 */
		async reviewChunk(paras, blocks, { lang, title, before = "", after = "", problems = [], run }) {
			let numbered = paras.map((p, i) => `[${i + 1}] (page ${p.page}) ${p.text}`).join("\n\n");
			let strip = ({ page, src, ...rest }) => rest;
			let current = JSON.stringify(blocks.map(strip));
			let issues = problems.map(p => `- block ${p.index + 1}: ${p.reason}`).join("\n");
			let context = "";
			if (before) context += `CONTEXT BEFORE (previous chunk's end, for reference only):\n…${before}\n\n`;
			if (after) context += `CONTEXT AFTER (next chunk's start, for reference only):\n${after}…\n\n`;
			let system = [
				`You are checking a first-pass ${lang} translation of an academic paper against its source fragments. The translation is for the researcher's private study notes; the researcher legally holds the paper.`,
				"You receive: the numbered SOURCE fragments, the CURRENT JSON blocks produced from them (same block format: ids, type, text/items/caption/header/rows/note), and a list of DETECTED ISSUES.",
				"",
				"Fix only these kinds of problems and leave everything else exactly as it is:",
				"- A block that starts mid-sentence, with an ellipsis, or with a lowercase English word: it is the second half of a sentence whose first half is in an earlier block (a sidebar box, table or figure was extracted in between). Merge the two halves into ONE complete paragraph (list all source ids it covers; they may be non-adjacent) and keep the intervening box after it.",
				"- Words in [square brackets] that are not in the source: remove them and translate what the source actually says.",
				"- A paragraph that ends mid-sentence: complete it from the source if the rest is in these fragments; if the rest is only in CONTEXT AFTER, leave it as is.",
				"- A source sentence that was omitted: add its translation in place.",
				`- Keep terminology, names, citations and numbers as in the first pass. Do not re-translate or re-phrase correct text. Do not add commentary.`,
				"Output ONLY the complete corrected JSON array of ALL blocks in reading order (not just the changed ones). Escape quotes inside strings.",
			].join("\n");
			let user = `Paper: ${title}\n\n${context}SOURCE FRAGMENTS:\n${numbered}\n\nCURRENT BLOCKS:\n${current}\n\nDETECTED ISSUES:\n${issues}`;
			let { text, usage } = await this.request({ system, user, run, effort: run?.fast ? "low" : undefined, maxTokens: 24000 });
			HighlightMirror.log(`recheck usage: ${JSON.stringify(usage)}`);
			let arr = this.parseJSONArray(text).filter(b => b && typeof b === "object");
			const size = (bs) => bs.reduce((n, b) => n + JSON.stringify(b).length, 0);
			if (!arr.length || size(arr) < size(blocks.map(strip)) * 0.6) {
				throw new Error(`재검수 결과가 비었거나 너무 짧습니다 (${arr.length} blocks)`);
			}
			return this.attachSources(arr, paras);
		},

		/**
		 * 2차 편집 패스: 이미 번역된 단락을 읽기 단위(1~3문장)로 나누고 핵심에 **볼드**를 단다.
		 * 문장은 고치지 않는다. 결과는 polishCheck로 원문과 글자 단위로 대조해, 다르면 버린다.
		 * @param {string[]} texts 번역 단락들
		 * @returns {Promise<Array<string[]|null>>} 단락별 조각 배열(검증 실패·변화 없음은 null)
		 */
		async polishParagraphs(texts, run) {
			if (!texts.length) return [];
			let numbered = texts.map((t, i) => JSON.stringify({ id: i + 1, text: t })).join("\n");
			let system = [
				"You are a copy-editor formatting a Korean translation of an academic paper so a researcher can read it comfortably on screen in their private study notes. The translation is already final.",
				"You receive numbered paragraphs as JSON lines. For each one, return the SAME text, character for character, with only two kinds of change:",
				"",
				"1. SPLIT into reading units: break a long paragraph into several shorter paragraphs of 1–3 sentences each (aim for 100–200 Korean characters; a unit longer than 250 characters that contains two or more sentences must be split again), at sentence boundaries where the thought moves on (a new claim, an example, a counterpoint, a list of studies, the conclusion of the paragraph). Never split inside a sentence or inside parentheses. A paragraph of one or two sentences stays whole.",
				"2. BOLD with **double asterisks** what a reader skimming the page must catch:",
				"   - the paper's central argument or thesis, and the key conclusion of a section (one sentence, or its core clause);",
				"   - a key concept where it is introduced or defined (just the term, e.g. **관계(relation)**);",
				"   - a key finding or number (e.g. **85%의 예측 정확도**);",
				"   - labels of enumerated research questions, propositions or stages (e.g. **(a)**).",
				"   Most reading units get zero or one bold; transitional or descriptive passages get none. Never bold several sentences together, citations, author names, or connectives. Keep any ** already present.",
				"",
				"Do NOT change, add, delete, reorder or re-translate any character. The only allowed edits are paragraph breaks and ** markers. If a paragraph needs nothing, return it as a single part.",
				"Output ONLY a JSON array covering every id: [{\"id\":1,\"parts\":[\"…\",\"…\"]}, …]. Escape quotes inside strings.",
			].join("\n");
			let model = this.polishModel();
			let total = texts.reduce((n, t) => n + t.length, 0);
			let { text, usage } = await this.request({ system, user: numbered, model, run, effort: run?.fast || this.provider(model).id === "openai" ? "low" : undefined, maxTokens: Math.min(32000, 4000 + total * 2) });
			HighlightMirror.log(`polish usage: ${JSON.stringify(usage)}`);
			let arr = this.parseJSONArray(text);
			let out = new Array(texts.length).fill(null);
			for (let r of arr) {
				let i = (r?.id | 0) - 1;
				if (i < 0 || i >= texts.length) continue;
				out[i] = HighlightMirror.polishCheck(texts[i], r.parts);
				if (!out[i] && Array.isArray(r.parts) && r.parts.length > 1) {
					// 검증 탈락 이유를 짧게 남긴다(어느 글자에서 어긋났는지)
					const bare = (s) => String(s).replace(/\*\*/g, "").replace(/\s+/g, "");
					let x = bare(texts[i]), y = bare(r.parts.join(""));
					let k = 0;
					while (k < x.length && x[k] === y[k]) k++;
					HighlightMirror.log(`polish reject #${i + 1}: ${x.length}/${y.length} chars, differs at ${k}: [${x.slice(Math.max(0, k - 8), k + 20)}] vs [${y.slice(Math.max(0, k - 8), k + 20)}]`);
				}
			}
			return out;
		},

		async ping() {
			let { text, model } = await this.request({ system: "Reply with the single word OK.", user: "ping", effort: "low", maxTokens: 16 });
			return `${model}: ${text.trim()}`;
		},
	},

	// ==================================================================== annotator
	annotator: {
		async create(pdf, page, match, { text, comment, color }) {
			let ann = new Zotero.Item("annotation");
			ann.libraryID = pdf.libraryID;
			ann.parentID = pdf.id;
			ann.annotationType = "highlight";
			ann.annotationText = text;
			ann.annotationComment = comment || "";
			ann.annotationColor = color;
			ann.annotationPageLabel = page.label;
			ann.annotationSortIndex = [
				String(page.index).padStart(5, "0"),
				String(Math.max(0, match.offset | 0)).padStart(6, "0"),
				String(Math.max(0, Math.round(page.height - match.top))).padStart(5, "0"),
			].join("|");
			ann.annotationPosition = JSON.stringify({ pageIndex: page.index, rects: match.rects });
			ann.addTag(HighlightMirror.TAG);
			await ann.saveTx();
			return ann.key;
		},

		async purgeAll() {
			let s = new Zotero.Search();
			s.libraryID = Zotero.Libraries.userLibraryID;
			s.addCondition("tag", "is", HighlightMirror.TAG);
			s.addCondition("itemType", "is", "annotation");
			let ids = await s.search();
			if (ids.length) await Zotero.Items.erase(ids);
			return ids.length;
		},
	},

	// ======================================================================== state
	state: {
		dir() {
			return HighlightMirror.paths.join(Zotero.DataDirectory.dir, "highlight-mirror");
		},

		async ensureDir() {
			await HighlightMirror.io.makeDirectory(this.dir(), { ignoreExisting: true });
		},

		file(prefix, item) {
			return HighlightMirror.paths.join(this.dir(), `${prefix}-${item.libraryID}-${item.key}.json`);
		},

		async readJSON(path, fallback) {
			try {
				if (await HighlightMirror.io.exists(path)) return await HighlightMirror.io.readJSON(path);
			}
			catch (e) { HighlightMirror.log(`readJSON failed ${path}: ${e}`); }
			return fallback;
		},

		/** 쓰다가 꺼져도 깨진 파일이 남지 않게 임시 파일에 쓰고 바꾼다 */
		async writeJSONSafe(path, data) {
			await HighlightMirror.io.writeJSON(path, data, { tmpPath: path + ".tmp" });
		},

		async loadNote(note) {
			return this.readJSON(this.file("note", note), { version: 1, done: {}, failed: {} });
		},

		async saveNote(note, data) {
			data.updated = new Date().toISOString();
			await HighlightMirror.io.writeJSON(this.file("note", note), data);
		},

		async loadMapping(note) {
			return this.readJSON(this.file("map", note), null);
		},

		async saveMapping(note, data) {
			await this.writeJSONSafe(this.file("map", note), data);
		},
	},

	// ======================================================================= server
	/**
	 * 로컬 HTTP 엔드포인트 (Zotero 커넥터 포트, 기본 23119, localhost 전용).
	 * 테스트·외부 자동화용. 예:
	 *   GET  /highlight-mirror/status
	 *   GET  /highlight-mirror/locate?item=<PDF key>&q=<원문 구절>        (드라이런: 좌표만 계산)
	 *   GET  /highlight-mirror/highlights?note=<note key>                 (노트에서 뽑은 하이라이트)
	 *   POST /highlight-mirror/sync      {"note": "<note key>"}            (실제 주석 생성)
	 *   POST /highlight-mirror/translate {"item": "<parent key>", "range": "45-80", "fast": true}  (번역 노트 생성, range·fast는 선택)
	 *   POST /highlight-mirror/polish    {"note": "<note key>"}            (기존 번역 노트 다듬기)
	 *   POST /highlight-mirror/stop                                        (진행 중인 번역 중단, 이어서 할 수 있음)
	 */
	server: {
		PATHS: ["/highlight-mirror/status", "/highlight-mirror/locate", "/highlight-mirror/highlights",
			"/highlight-mirror/sync", "/highlight-mirror/translate", "/highlight-mirror/note", "/highlight-mirror/item",
			"/highlight-mirror/polish", "/highlight-mirror/stop"],

		register() {
			if (!Zotero.Server || !Zotero.Server.Endpoints) return;
			for (let path of this.PATHS) {
				let handler = this.handlers[path.split("/").pop()];
				Zotero.Server.Endpoints[path] = function () {
					this.supportedMethods = ["GET", "POST"];
					this.supportedDataTypes = ["application/json", "application/x-www-form-urlencoded", "text/plain"];
					this.permitBookmarklet = false;
					this.init = async (options) => {
						try {
							let params = Object.fromEntries(options.searchParams?.entries?.() || []);
							let data = options.data;
							if (typeof data === "string" && data.trim()) {
								try { data = JSON.parse(data); } catch (e) { /* keep string */ }
							}
							if (data && typeof data === "object") Object.assign(params, data);
							let result = await handler(params);
							return [200, "application/json", JSON.stringify(result, null, 1)];
						}
						catch (e) {
							HighlightMirror.log(`endpoint error: ${e}\n${e.stack || ""}`);
							return [500, "application/json", JSON.stringify({ error: String(e.message || e) })];
						}
					};
				};
			}
			HighlightMirror.log("endpoints registered");
		},

		unregister() {
			if (!Zotero.Server || !Zotero.Server.Endpoints) return;
			for (let path of this.PATHS) delete Zotero.Server.Endpoints[path];
		},

		byKey(key) {
			let lib = Zotero.Libraries.userLibraryID;
			let item = Zotero.Items.getByLibraryAndKey(lib, key);
			if (!item) throw new Error(`item not found: ${key}`);
			return item;
		},

		handlers: {
			async status() {
				let HM = HighlightMirror;
				let pdfjs = null;
				try {
					let lib = await HM.pdfText.getLib();
					pdfjs = { ok: true, version: lib.version || null };
				}
				catch (e) {
					pdfjs = { ok: false, error: String(e.message || e) };
				}
				let menus = Zotero.getMainWindows().map(w => ({
					sync: !!w.document.getElementById("hm-menu-sync"),
					translate: !!w.document.getElementById("hm-menu-translate"),
					itemmenu: !!w.document.getElementById("zotero-itemmenu"),
					labels: [...w.document.querySelectorAll("[id^='hm-menu-']")].map(el => el.getAttribute("label")).filter(Boolean),
				}));
				return {
					plugin: "highlight-mirror",
					version: HM.version,
					zotero: Zotero.version,
					windows: menus,
					model: HM.pref("model"),
					hasApiKey: !!HM.claude.keyFor(HM.claude.mainModel()),
					translating: HM._run && { title: HM._run.title, done: HM._run.done, total: HM._run.total, stopping: HM._run.stop },
					autoSync: false,
					readerMenu: !!HM._readerHandler,
					stateDir: HM.state.dir(),
					pdfjs,
				};
			},

			async locate(p) {
				let HM = HighlightMirror;
				let pdf = HM.server.byKey(p.item);
				if (!pdf.isPDFAttachment()) throw new Error("item is not a PDF attachment");
				let pages = await HM.pdfText.getPages(pdf);
				let hint = p.page !== undefined ? parseInt(p.page, 10) : undefined;
				let m = p.q ? HM.matcher.findInDocument(pages, p.q, hint) : null;
				return {
					pages: pages.length,
					words: pages.reduce((n, pg) => n + pg.words.length, 0),
					match: m,
					sample: pages[0]?.text.slice(0, 200),
				};
			},

			async highlights(p) {
				let note = HighlightMirror.server.byKey(p.note);
				if (!note.isNote()) throw new Error("item is not a note");
				return HighlightMirror.noteParser.extract(note.getNote());
			},

			async note(p) {
				let note = HighlightMirror.server.byKey(p.note);
				if (!note.isNote()) throw new Error("item is not a note");
				let html = note.getNote();
				return { key: note.key, length: html.length, paragraphs: (html.match(/<p>/g) || []).length,
					headings: (html.match(/<h[123]>/g) || []).length, tables: (html.match(/<table>/g) || []).length,
					lists: (html.match(/<[uo]l>/g) || []).length, quotes: (html.match(/<blockquote>/g) || []).length,
					tail: html.slice(-300), html: p.full ? html : undefined };
			},

			async item(p) {
				let item = HighlightMirror.server.byKey(p.item);
				let notes = Zotero.Items.get(item.getNotes ? item.getNotes() : []);
				let pdf = item.isRegularItem() ? await HighlightMirror.findPDF(item) : null;
				return { key: item.key, title: item.getField("title"), pdf: pdf && pdf.key,
					notes: notes.map(n => ({ key: n.key, tags: n.getTags().map(t => t.tag), length: n.getNote().length })) };
			},

			async sync(p) {
				let note = HighlightMirror.server.byKey(p.note);
				if (!note.isNote()) throw new Error("item is not a note");
				await HighlightMirror.syncNote(note, { manual: p.manual !== "false" && p.manual !== false });
				return await HighlightMirror.state.loadNote(note);
			},

			async translate(p) {
				let parent = HighlightMirror.server.byKey(p.item);
				let resume = !!(await HighlightMirror.unfinishedNote(parent));
				let res = await HighlightMirror.translateItem(parent, { resume, range: String(p.range || ""), fast: p.fast === undefined ? undefined : p.fast === true || p.fast === "true" });
				return { ok: res.status === "done", resumed: resume, ...res, notes: parent.getNotes().length };
			},

			async stop() {
				return { stopped: HighlightMirror.stopTranslation() };
			},

			async polish(p) {
				let note = HighlightMirror.server.byKey(p.note);
				if (!note.isNote()) throw new Error("item is not a note");
				return await HighlightMirror.polishNote(note);
			},
		},
	},

	// ======================================================================== prefs
	prefs: {
		async testConnection(window) {
			try {
				let r = await HighlightMirror.claude.ping();
				window.alert(`연결 성공 — ${r}`);
			}
			catch (e) {
				window.alert(`연결 실패\n${e.message || e}`);
			}
		},

		openDebug(_window) {
			Zotero.Debug.setStore(true);
			Zotero.openInViewer("chrome://zotero/content/debugViewer.html");
		},

		async purgeAll(window) {
			if (!window.confirm("이 플러그인이 만든 PDF 주석(태그 highlight-mirror)을 모두 삭제할까요? 되돌릴 수 없습니다.")) return;
			let n = await HighlightMirror.annotator.purgeAll();
			window.alert(`${n}개 삭제됨`);
		},
	},
};
