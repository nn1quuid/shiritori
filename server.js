const fs = require("fs");
const http = require("http");

const cowsay = require("cowsay");
const express = require("express");
const { Server } = require("socket.io");

const state = require("./state");
const utils = require("./utils");
const socketHandler = require("./socket");

const PORT = 10000;

const TOKEN_TTL_SEC = 60;
const MAX_WORD_LENGTH = 25;
const USERNAME_MAX_LENGTH = 12;
const ROOM_NAME_MAX_LENGTH = 16;
const MIN_ROOM_PLAYERS = 2;
const MAX_ROOM_PLAYERS = 10;
const DEFAULT_ROOM_CAPACITY = 4;

const HIRAGANA_PATTERN = /^[ぁ-んー]+$/;
const BIDI_OVERRIDE_PATTERN = /[\u202e]/;
const EMPTY_NAME_PATTERN = /^[\u0009-\u000d\u001c-\u0020\u034f\u1680\u180e\u2000-\u200f\u202f\u205f\u2060-\u2063\u3000\u3164\ufeff\u034f\u2028\u2029\u202a-\u202e\u2061-\u2063\ufeff]+$/;

const PLAYER_ERROR_MESSAGES = {
    0: "エラーが発生しました。再度ログインしてください。",
    1: "サーバーが再起動しました。再度ログインしてください。",
    2: "プレイヤーデータが見つかりませんでした。再度ログインしてください。",
    3: "プレイヤーデータが一致しませんでした。再度ログインしてください。",
    4: "エラーが発生しました。再度ログインしてください。"
};

const CPU_LOST_MESSAGES = [
    "CPUは次の単語が浮かびませんでした。",
    "CPUの辞書が限界に達しました。",
    "CPUはもう単語を見つけることができません。",
    "CPUは単語を使い切ってしまいました。",
    "CPUに使用可能な単語が残っていません。"
];

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    pingInterval: 10000,
    pingTimeout: 5000
});

app.disable("x-powered-by");
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));
app.set("view engine", "ejs");

state.gameServerStartAt = utils.getUnix().hex;
console.log(cowsay.say({
    text: `This server is ${state.gameServerStartAt}`,
    f: "small",
    y: true
}));

function newToken(unique = "uq") {
    const token = `${utils.randint(0, 9999)}${unique}${utils.getUnix().hex}`;
    state.tokens.set(token, utils.getUnix().timestamp);
    setTimeout(() => {
        state.tokens.delete(token);
        console.log("[Auto-deleted Token]", token);
    }, TOKEN_TTL_SEC * 1000);
    console.log("[New Token]", token, `(${TOKEN_TTL_SEC}sec)`);
    return token;
}

// --- しりとり用の文字変換テーブル ---
const VOWEL_CHAR_MAP = new Map();
for (const [chars, vowel] of [
    ["あかさたなはまやらわがざだばぱぁゃ", "あ"],
    ["いきしちにひみりぎじぢびぴぃ", "い"],
    ["うくすつぬふむゆるぐずづぶぷぅっゅ", "う"],
    ["えけせてねへめれげぜでべぺぇ", "え"],
    ["おこそとのほもよろをごぞどぼぽぉょ", "お"]
]) {
    for (const char of chars) {
        VOWEL_CHAR_MAP.set(char, vowel);
    }
}

const SMALL_KANA_TO_LARGE = new Map([
    ["ぁ", "あ"],
    ["ぃ", "い"],
    ["ぅ", "う"],
    ["ぇ", "え"],
    ["ぉ", "お"],
    ["っ", "つ"],
    ["ゃ", "や"],
    ["ゅ", "ゆ"],
    ["ょ", "よ"],
    ["ゎ", "わ"],
    ["ゕ", "か"],
    ["ゖ", "け"]
]);

// --- 単語データ ---
const WORDS_FILE = "words.json";
const wordsDict = JSON.parse(fs.readFileSync(WORDS_FILE, "utf-8"));
const wordKeys = Object.keys(wordsDict);
const allWords = Object.values(wordsDict).flat();
const activeWordCount = allWords.filter((word) => !word.endsWith("ん")).length;
console.log("現在の収録単語数:", allWords.length);
console.log("利用可能な単語数:", activeWordCount);

/**
 * ユーザー名からプレイヤーIDを生成する
 * @param {string} username
 * @returns {string}
 */
function makePlayerId(username) {
    const playerIndex = state.playersMap.size;
    const nameLength = [...username].length;
    const pid = `${playerIndex}u${nameLength}t${utils.getUnix().hex}`;
    console.log(`[New User] ${username} => ${pid}`);
    return pid;
}

class Room {
    constructor(id, name, maxPlayers = DEFAULT_ROOM_CAPACITY) {
        const createdAt = utils.getUnix();
        this.id = id;
        this.name = name;
        this.createdAt = {
            timestamp: createdAt.timestamp,
            str: utils.unixToJSTstr(createdAt.timestamp)
        };
        this.maxPlayers = Number(maxPlayers);
        this.maxInactiveSec = 60 * 5;
        this.usedWords = ["しりとり"];
        this.players = [];
        this.turn = 0;
        this.turnIndex = 0;
    }

    ago(timestamp) {
        const now = utils.getUnix().timestamp;
        const dt = now - timestamp;
        let msg = `${dt} 秒前`;
        if (dt >= 60 && dt < 3600) {
            msg = `${Math.floor(dt / 60)} 分前`;
        } else if (dt >= 3600) {
            const hours = Math.floor(dt / 3600);
            const minutes = Math.floor((dt - 3600 * hours) / 60);
            msg = `${hours} 時間 ${minutes} 分前`;
        }
        return msg;
    }

    delete() {
        if (state.roomsMap.delete(this.id)) {
            console.log("[Room Delete]", this.id);
        }
    }

    roomInit() {
        this.players = [];
        this.wordInit();
        console.log("[Room Init]", this.id);
    }

    wordInit() {
        this.usedWords = ["しりとり"];
        this.turn = 0;
        this.turnIndex = 0;
    }

    latestWord() {
        return this.usedWords.at(-1);
    }

    getCurrentTurnPlayer() {
        return this.players[this.turnIndex];
    }

    /**
     * プレイヤーをルームから退出させる
     * @param {string} socketId
     * @param {Player} player
     */
    leave(socketId, player) {
        player.sockets = player.sockets.filter((id) => id !== socketId);

        const playerIndex = this.players.indexOf(player);
        if (playerIndex < 0) {
            return { ok: false };
        }

        this.players.splice(playerIndex, 1);
        if (playerIndex < this.turnIndex) {
            this.turnIndex--;
        }
        if (this.turnIndex >= this.players.length) {
            this.turnIndex = 0;
        }
        player.lastActivity = 0;
        return { ok: true };
    }

    /**
     * 送信された単語を検証する
     * @param {string} pid
     * @param {string} word
     * @returns {{ ok: boolean, reason?: string }}
     */
    submit(pid, word) {
        const fail = (reason) => ({ ok: false, reason });

        if (typeof pid !== "string" || typeof word !== "string" || !pid || !word) {
            return fail();
        }

        const player = state.playersMap.get(pid);
        if (!player || !this.players.includes(player)) {
            return fail();
        }

        player.updateActivity();

        if (this.players.length < 2) {
            return fail("2人以上になるまでゲームを開始できません。");
        }
        if (this.getCurrentTurnPlayer() !== player) {
            return fail("あなたのターンではありません。");
        }

        const normalized = wordNormalize(word);
        if (!HIRAGANA_PATTERN.test(normalized.hiragana)) {
            return fail("この単語は使用できません。");
        }

        const lastNormalized = wordNormalize(this.latestWord());
        if (lastNormalized.nextFirstChar !== normalized.firstChar) {
            return fail("しりとりが成立していません。");
        }

        if (this.usedWords.includes(normalized.hiragana)) {
            return fail("この単語は既に使われています。");
        }

        return { ok: true };
    }

    /**
     * 検証済みの単語を履歴に追加し、手番を進める
     * @param {string} word
     * @returns {string} 正規化された単語
     */
    accept(word) {
        const normalized = wordNormalize(word);
        this.usedWords.push(normalized.hiragana);
        if (this.players.length > 0) {
            this.turnIndex = (this.turnIndex + 1) % this.players.length;
        }
        return normalized.hiragana;
    }
}

class Player {
    constructor(playerId, displayName) {
        this.id = playerId;
        this.displayName = displayName;
        this.themeColor = "#318bf2";

        this.lastActivity = 0;
        this.sockets = [];

        this.lastResWord = "";
        this.gameUsedWords = [];
        this.cpuLost = false;
        this.lost = false;
        this.turn = 1;
    }

    updateActivity() {
        this.lastActivity = utils.getUnix().timestamp;
    }

    resetCpuGame() {
        this.lastResWord = "";
        this.gameUsedWords = [];
        this.cpuLost = false;
        this.lost = false;
        this.turn = 1;
    }
}

// 動作確認用のルーム
(function createExampleRoom() {
    const room = new Room("0", "Example Room");
    state.roomsMap.set(room.id, room);
    console.log("New Room:", room.id, room.name);
})();

/**
 * プレイヤーデータを取得する
 * @param {string} pid
 * @returns {{ isValid: boolean, player: Player | undefined, resId: number }}
 */
function getPlayer(pid) {
    const invalid = (resId) => ({
        isValid: false,
        player: undefined,
        resId
    });

    if (typeof pid !== "string") {
        return invalid(4);
    }

    let split;
    try {
        split = utils.pidSplit(pid);
    } catch {
        return invalid(4);
    }

    const { pUnixHex, pIndex, pNameLen } = split;
    if (!utils.isValidUnix(state.gameServerStartAt, pUnixHex)) {
        return invalid(1);
    }

    const player = Array.from(state.playersMap.values())[pIndex];
    if (!player) {
        return invalid(2);
    }
    if ([...player.displayName].length !== pNameLen) {
        return invalid(3);
    }

    return {
        isValid: true,
        player,
        resId: 0
    };
}

/**
 * しりとり用に単語を正規化する
 * @param {string} inputWord
 */
function wordNormalize(inputWord) {
    const converted = [...inputWord]
        .map((char) => {
            // カタカナをひらがなに変換
            return /[ァ-ヶ]/.test(char)
                ? String.fromCharCode(char.charCodeAt(0) - 0x60)
                : char;
        })
        .join("");

    const firstChar = converted[0];
    const rawLastChar = converted.at(-1);
    const lastChar = SMALL_KANA_TO_LARGE.get(rawLastChar) ?? rawLastChar;
    // 伸ばし棒の場合は直前の文字の母音を次の開始文字にする
    const nextFirstChar = lastChar === "ー"
        ? VOWEL_CHAR_MAP.get(converted.at(-2))
        : lastChar;

    return {
        input: inputWord,
        converted,
        hiragana: converted,
        lastChar,
        firstChar,
        nextFirstChar
    };
}

function newCpuGameData() {
    return {
        word: "",
        turn: " - ",
        nav: "",
        navType: "error"
    };
}

function renderCpuError(res, resId) {
    return res.render("cpu", {
        ...newCpuGameData(),
        nav: PLAYER_ERROR_MESSAGES[resId] ?? PLAYER_ERROR_MESSAGES[0]
    });
}

/**
 * CPUが次に返す単語を選ぶ
 * @param {string[]} history
 * @returns {string | false}
 */
function cpuResponse(history) {
    const nextFirstChar = wordNormalize(history.at(-1)).nextFirstChar;
    const candidates = nextFirstChar ? wordsDict[nextFirstChar] : undefined;
    if (!candidates) {
        return false;
    }

    const available = candidates.filter((word) => !history.includes(word));
    if (available.length === 0) {
        return false;
    }

    let result;
    let attempts = 0;
    do {
        if (attempts > 20) {
            return false;
        }
        result = utils.choice(available);
        attempts++;
    } while (result.endsWith("ん"));

    return result;
}

function battle() {
    const history = ["しりとり"];
    let loop = 0;
    while (true) {
        const result = cpuResponse(history);
        loop++;
        if (result === false) {
            break;
        }
        history.push(result);
    }
    return { loop, history };
}

/**
 * CPU対戦でCPUが返す単語を選ぶ
 * @param {Player} player
 * @param {string} firstChar
 * @returns {string | undefined}
 */
function chooseCpuWord(player, firstChar) {
    const candidates = wordsDict[firstChar];
    if (!candidates) {
        return undefined;
    }

    const available = candidates.filter((word) => !player.gameUsedWords.includes(word));
    if (available.length === 0) {
        return undefined;
    }

    let result;
    let attempts = 0;
    do {
        result = utils.choice(available);
        if (!result.endsWith("ん")) {
            break;
        }
        attempts++;
    } while (attempts <= 20);

    return result;
}

function renderRooms(res, msg) {
    return res.render("rooms", {
        roomsArray: [...state.roomsMap.values()],
        token: newToken("srrm"),
        msg
    });
}

// --- 単語帳 ---
app.get("/dict", (req, res) => {
    const wordCounts = wordKeys.map((key) => wordsDict[key].length);
    const min = Math.min(...wordCounts);
    const max = Math.max(...wordCounts);
    const total = wordCounts.reduce((sum, count) => sum + count, 0);
    const avg = Math.round((total / wordCounts.length) * 10) / 10;
    const sortedCounts = wordCounts.toSorted((a, b) => a - b);
    const center = sortedCounts[Math.round(wordCounts.length / 2)];
    const showDetail = Boolean(req.query.detail);

    console.log(min, max, total, wordCounts.length, avg, center);

    const sections = [
        "<html><body>",
        `${JSON.stringify(sortedCounts)}<br>`,
        `min: ${min}, max: ${max}, center: ${center}, avg: ${avg}, total: ${total} (keys: ${wordCounts.length})<br>`,
        "<a href='/dict?detail=true'>Detail</a>&emsp;<a href='/dict'>Default</a><hr>"
    ];
    for (const key of wordKeys) {
        let line = `${key} から始まる単語数: ${wordsDict[key].length}`;
        if (showDetail) {
            line += ` ${JSON.stringify(wordsDict[key])}`;
        }
        sections.push(`${line}<hr>`);
    }
    sections.push("</body></html>");
    return res.send(sections.join(""));
});

app.get("/all", (req, res) => {
    return res.send(allWords.map((word) => `"${word}"`).join(", "));
});

// --- CPU対戦 ---
app.get("/init", (req, res) => {
    const { pid } = req.query ?? {};
    const pidChk = getPlayer(pid);
    if (!pidChk.isValid) {
        console.log(`${pid}: invalid`);
        return res.redirect("/");
    }
    pidChk.player.resetCpuGame();
    return res.redirect(`/cpu?pid=${pid}`);
});

app.get("/start", (req, res) => {
    return res.redirect("/cpu");
});

app.get("/cpu", (req, res) => {
    const { pid } = req.query ?? {};
    if (!pid) {
        return res.redirect("/");
    }

    const pidChk = getPlayer(pid);
    if (!pidChk.isValid) {
        console.log(pidChk.resId);
        return renderCpuError(res, pidChk.resId);
    }

    const player = pidChk.player;
    const gameData = newCpuGameData();
    gameData.nav = `${player.displayName} さん、おかえりなさい`;
    gameData.navType = "info";

    if (player.cpuLost || player.lost) {
        player.resetCpuGame();
        gameData.nav = "好きな単語から始めましょう";
        console.log(`${pid}: init`);
    }
    if (player.lastResWord === "") {
        gameData.nav = "好きな単語から始めましょう";
    }

    gameData.word = player.lastResWord;
    gameData.turn = player.turn;
    return res.render("cpu", gameData);
});

app.get("/auto", (req, res) => {
    return res.render("auto", battle());
});

app.post("/cpu", (req, res) => {
    const gameData = newCpuGameData();
    const { playerId, word } = req.body ?? {};
    console.log("Player ID: ", playerId);

    if (!playerId) {
        gameData.nav = "ログイン情報が不正です。";
        return res.render("cpu", gameData);
    }

    const pidChk = getPlayer(playerId);
    if (!pidChk.isValid) {
        gameData.nav = "エラーが発生しました。再度ログインしてください。";
        return res.render("cpu", gameData);
    }

    const player = pidChk.player;
    if (player.cpuLost || player.lost) {
        player.resetCpuGame();
        console.log(`${playerId}: init`);
        return res.redirect("/cpu");
    }

    gameData.navType = "warn";
    gameData.word = player.lastResWord;
    gameData.turn = player.turn;

    const userWord = typeof word === "string" ? word.trim() : "";
    if (userWord.length > MAX_WORD_LENGTH) {
        gameData.nav = "最大文字数は25文字です。";
        return res.render("cpu", gameData);
    }
    if (userWord === "") {
        gameData.nav = "単語を送信してください。";
        return res.render("cpu", gameData);
    }

    const userNorm = wordNormalize(userWord);
    if (!HIRAGANA_PATTERN.test(userNorm.hiragana)) {
        gameData.nav = "ひらがな で入力してください";
        return res.render("cpu", gameData);
    }

    const lastResNorm = wordNormalize(player.lastResWord);
    if (player.lastResWord !== "" && userNorm.firstChar !== lastResNorm.nextFirstChar) {
        gameData.nav = "しりとりが成立していません！";
        return res.render("cpu", gameData);
    }
    if (player.gameUsedWords.includes(userNorm.hiragana)) {
        gameData.nav = "その単語は既に使われています。";
        return res.render("cpu", gameData);
    }

    player.gameUsedWords.push(userNorm.hiragana);

    if (userNorm.nextFirstChar === "ん") {
        player.lost = true;
        gameData.nav = `「ん」が付いてしまいました。${player.displayName} さんの負け……`;
        gameData.navType = "error";
        return res.render("cpu", gameData);
    }

    const resWord = chooseCpuWord(player, userNorm.nextFirstChar);
    if (resWord === undefined) {
        player.cpuLost = true;
        gameData.word = " - - - - ";
        gameData.nav = `${utils.choice(CPU_LOST_MESSAGES)} ${player.displayName} さんの勝ち！`;
        gameData.navType = "win";
        return res.render("cpu", gameData);
    }

    player.gameUsedWords.push(resWord);
    const resNorm = wordNormalize(resWord);
    if (resNorm.nextFirstChar === "ん") {
        player.cpuLost = true;
        gameData.nav = `CPUが「ん」で終わりました。${player.displayName} さんの勝ち！`;
        gameData.navType = "win";
    }

    player.turn++;
    gameData.turn = player.turn;
    gameData.word = resWord;
    player.lastResWord = resWord;

    if (/^\s*$/.test(resWord)) {
        gameData.navType = "error";
    }

    console.log(`Player: ${userWord} ---> CPU: ${resWord}`);
    return res.render("cpu", gameData);
});

app.get("/test/status", (req, res) => {
    const sections = [
        `
        <link rel="stylesheet" href="https://cdn.datatables.net/1.13.8/css/jquery.dataTables.min.css">
        <script src="https://code.jquery.com/jquery-3.7.1.min.js"></script>
        <script src="https://cdn.datatables.net/1.13.8/js/jquery.dataTables.min.js"></script>`,
        "<table border='1' id='statusTable'><thead><tr>",
        "<td>開始文字</td> <td>使用可能単語数</td> <td>単語総数</td> <td>使用可能割合</td> <td>帰着単語数</td> <td>平均文字数</td> <td>最頻文字長</td>",
        "</tr></thead><tbody>"
    ];

    for (const key of wordKeys) {
        const words = wordsDict[key];
        const availableWords = words.filter((word) => !word.endsWith("ん"));
        const continueWords = allWords.filter((word) => wordNormalize(word).nextFirstChar === key);
        const totalLength = availableWords.reduce((sum, word) => sum + word.length, 0);
        const averageLength = Math.round((totalLength / availableWords.length) * 10) / 10;
        const modes = utils.mode(availableWords.map((word) => word.length));
        sections.push(`<tr> <th>${key}</th> <td>${availableWords.length}</td> <td>${words.length}</td> <td>${Math.round(availableWords.length / words.length * 1000) / 10}%</td> <td>${continueWords.length}</td> <td>${averageLength}</td> <td>${modes.modes.join(", ")} (${modes.count}個)</td> </tr>`);
    }

    sections.push("</tbody></table>");
    sections.push(`
        <script>
        $(function(){
        $("#statusTable").DataTable({
            paging: false,
            searching: false
        });
        });
        </script>
    `);
    return res.send(sections.join(""));
});

app.post("/api/history", (req, res) => {
    const { pid, turn } = req.body ?? {};
    const errorResponse = () => res.status(400).json({ history: undefined, resType: "error" });

    if (!pid || !turn) {
        return errorResponse();
    }

    const pidChk = getPlayer(pid);
    if (!pidChk.isValid || Number(turn) !== pidChk.player.turn) {
        return errorResponse();
    }

    return res.status(201).json({
        history: pidChk.player.gameUsedWords,
        resType: "ok"
    });
});

function publicPlayer(player) {
    if (!player) {
        return undefined;
    }
    return {
        id: player.id,
        displayName: player.displayName,
        themeColor: player.themeColor
    };
}

app.post("/api/pid", (req, res) => {
    const { pid } = req.body ?? {};
    const response = {
        ok: false,
        player: undefined
    };
    if (!pid || typeof pid !== "string") {
        return res.status(400).json(response);
    }

    const player = state.playersMap.get(pid);
    if (!player) {
        return res.status(400).json(response);
    }

    response.ok = true;
    response.player = publicPlayer(player);
    return res.json(response);
});

// --- ルーム ---
app.get("/new/room", (req, res) => {
    return res.redirect("/rooms");
});

app.post("/new/room", (req, res) => {
    let { roomname, maxPlayers, pid, token } = req.body ?? {};
    if ([roomname, maxPlayers, pid, token].some((value) => typeof value !== "string")) {
        return renderRooms(res, "エラーが発生しました。再度お試しください。");
    }
    if (!state.tokens.has(token)) {
        console.log("Invalid token: " + token);
        return renderRooms(res, "トークンの有効期限が切れました。再度お試しください。");
    }
    state.tokens.delete(token);

    roomname = roomname.trim().slice(0, ROOM_NAME_MAX_LENGTH);
    if (roomname === "") {
        return renderRooms(res, "部屋名を入力してください。");
    }

    const pidChk = getPlayer(pid);
    if (!pidChk.isValid) {
        return res.redirect("/");
    }

    const playerCount = Number(maxPlayers);
    if (!Number.isInteger(playerCount)) {
        return renderRooms(res, "最大人数は整数で入力してください。");
    }
    const capacity = Math.min(MAX_ROOM_PLAYERS, Math.max(MIN_ROOM_PLAYERS, playerCount));

    const roomId = utils.getUnix().hex;
    const newRoom = new Room(roomId, roomname, capacity);
    state.roomsMap.set(roomId, newRoom);
    console.log("New Room:", roomId, roomname, capacity);
    return res.redirect(`/room/${roomId}`);
});

// --- ユーザー ---
app.post("/new/user", (req, res) => {
    const { username } = req.body ?? {};
    const sendError = (msg) => res.status(400).json({
        resType: "Error",
        errMsg: msg
    });

    if (typeof username !== "string") {
        return sendError("ユーザーネームを入力してください。");
    }
    if (username.length > 100) {
        return sendError("ユーザーネームが長すぎます。");
    }
    if (username.trim() === "") {
        return sendError("ユーザーネームを入力してください。");
    }
    if ([...username].length > USERNAME_MAX_LENGTH) {
        return sendError("ユーザーネームは最大 12 文字です。");
    }
    if (BIDI_OVERRIDE_PATTERN.test(username)) {
        return sendError("使用できない文字が含まれています。");
    }
    if (EMPTY_NAME_PATTERN.test(username)) {
        return sendError("名前を空白にすることはできません。");
    }

    try {
        const pid = makePlayerId(username);
        const newUser = new Player(pid, username);
        state.playersMap.set(newUser.id, newUser);
        return res.status(201).json({
            resType: "OK",
            pid: newUser.id,
            displayName: newUser.displayName
        });
    } catch (error) {
        console.log(error);
        return sendError("エラーが発生しました。");
    }
});

app.post("/pidchk", (req, res) => {
    const { playerId } = req.body ?? {};
    const pidChk = getPlayer(playerId);
    if (!pidChk.isValid) {
        return res.status(400).json({
            resType: "Error",
            msg: "不正なID"
        });
    }
    return res.status(201).json({
        resType: "OK",
        pid: pidChk.player.id,
        username: pidChk.player.displayName,
        player: pidChk.player
    });
});

// --- 設定 ---
app.get("/settings/profile", (req, res) => {
    return res.render("profile", { display: false, alert: "" });
});

app.post("/settings/profile", (req, res) => {
    const { theme, pid } = req.body ?? {};
    if (!theme || !pid) {
        return res.render("profile", { display: true, alert: "danger" });
    }

    const pidChk = getPlayer(pid);
    if (!pidChk.isValid) {
        return res.render("profile", { display: true, alert: "danger" });
    }

    if (theme !== "none") {
        pidChk.player.themeColor = theme
            .replace("blue", "#318bf2")
            .replace("yellow", "#e0e31b");
    }
    return res.render("profile", { display: true, alert: "success" });
});

// --- ページ ---
app.get("/main", (req, res) => {
    return res.render("main");
});

app.get("/logout", (req, res) => {
    return res.render("logout");
});

app.get("/rooms", (req, res) => {
    return renderRooms(res);
});

app.get("/room/:id", (req, res) => {
    const { id } = req.params;
    const room = state.roomsMap.get(id);
    if (!room) {
        return res.redirect("/");
    }
    return res.render("room", { id, room });
});

app.get("/", (req, res) => {
    return res.render("index");
});

socketHandler(io, { state, getPlayer });

app.use((req, res) => {
    res.status(404).render("404");
    console.log("404", req.url);
});

server.listen(PORT, () => {
    console.log(`Node version: ${process.version}`);
    console.log("http://localhost:" + PORT);
});
