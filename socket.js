const utils = require("./utils");

const EVENTS = {
    ROOM_JOIN_SPECTATOR: "room:join-spectator",
    ROOM_JOIN_ACCEPT: "room:join-accept",
    ROOM_JOIN_DENIED: "room:join-denied",
    ROOM_JOIN_PLAYER: "room:join-player",
    ROOM_LEAVE: "room:leave",
    ROOM_RESET_ACTIVE: "room:reset-active",
    ALERT_INFO: "info",
    ALERT_ERROR: "error",
    ALERT_WARN: "warn",
    GAME_NOT_YOUR_TURN: "game:not-your-turn",
    GAME_YOUR_TURN: "game:your-turn",
    GAME_UPDATE_PLAYER_DATA: "game:update-playerData",
    GAME_UPDATE_LATEST: "game:update-latest",
    GAME_ADD_HISTORY: "game:add-history",
    GAME_RESET_HISTORY: "game:reset-history",
    GAME_RESET_OK: "game:reset-ok",
    GAME_SUBMIT: "game:submit",
    GAME_SEND_HISTORY: "game:send-history",
    GAME_PLZ_WAIT: "game:plz-wait"
};

const USER_ROLE = {
    PLAYER: "player",
    SPECTATOR: "spectator"
};

const MAX_WORD_LENGTH = 25;
const INACTIVITY_CHECK_INTERVAL_MS = 5000;
const ROOM_DELETE_DELAY_MS = 10000;

module.exports = (io, { state, getPlayer }) => {
    const getRoom = (roomId) => state.roomsMap.get(roomId);

    const updateActivity = (player) => {
        player.updateActivity();
    };

    const sendError = (socket, message) => {
        socket.emit(EVENTS.ALERT_ERROR, message);
        socket.disconnect();
    };

    /**
     * 現在の手番を含めたプレイヤー情報をルーム全員に通知する
     */
    const emitPlayerData = (roomId) => {
        const room = getRoom(roomId);
        if (!room) {
            return;
        }

        const playerNames = room.players.map((player) => player.displayName);
        const currentPlayer = room.getCurrentTurnPlayer();
        const currentPlayerIndex = room.players.indexOf(currentPlayer);

        io.to(roomId).emit(EVENTS.GAME_NOT_YOUR_TURN);
        if (playerNames.length >= 2) {
            const currentSocketId = currentPlayer?.sockets[0];
            if (currentSocketId) {
                io.to(currentSocketId).emit(EVENTS.GAME_YOUR_TURN);
            }
        }
        io.to(roomId).emit(EVENTS.GAME_UPDATE_PLAYER_DATA, {
            playerNames,
            ctp: currentPlayer?.displayName,
            ctpIndex: currentPlayerIndex
        });
    };

    /**
     * 手番プレイヤーが一定時間操作しなかった場合に切断する
     */
    const startInactivityCheck = (socket, room, player) => {
        const check = () => {
            if (room.players.length <= 1 || room.getCurrentTurnPlayer()?.id !== player.id) {
                // 待機中のプレイヤーは放置扱いにしない
                updateActivity(player);
                return;
            }
            if (utils.getUnix().timestamp - player.lastActivity > room.maxInactiveSec) {
                socket.disconnect();
                clearInterval(socket.data.checkActiveLoop);
            }
        };
        socket.data.checkActiveLoop = setInterval(check, INACTIVITY_CHECK_INTERVAL_MS);
    };

    const handleJoinSpectator = (socket, payload) => {
        const { roomId, playerId } = payload ?? {};
        const room = getRoom(roomId);
        if (!room) {
            return sendError(socket, "このルームは存在しません。");
        }

        // 観戦は満室でも許可するが、ログインは必須
        const pidChk = getPlayer(playerId);
        if (!pidChk.isValid) {
            return sendError(socket, "ログインしてください。");
        }
        const player = pidChk.player;

        socket.join(roomId);
        socket.data.roomId = roomId;
        socket.data.playerId = player.id;
        socket.data.as = USER_ROLE.SPECTATOR;
        console.log(`${player.displayName} joined room ${roomId} as spectator`);

        socket.emit(EVENTS.GAME_SEND_HISTORY, room.usedWords);
    };

    const handleJoinRoom = (socket) => {
        const { roomId, playerId } = socket.data;
        const room = getRoom(roomId);
        const denyJoin = (message) => {
            socket.emit(EVENTS.ROOM_JOIN_DENIED);
            sendError(socket, message);
        };

        if (!room) {
            return denyJoin("このルームは存在しません。");
        }

        const pidChk = getPlayer(playerId);
        if (!pidChk.isValid) {
            return denyJoin("ログインしてください。");
        }
        const player = pidChk.player;

        if (player.sockets.length >= 1) {
            return denyJoin("多重起動はできません。");
        }
        if (room.players.length >= room.maxPlayers) {
            socket.emit(EVENTS.ROOM_JOIN_DENIED);
            return socket.emit(EVENTS.ALERT_WARN, "このルームは満室です。");
        }

        socket.data.as = USER_ROLE.PLAYER;
        player.sockets.push(socket.id);
        room.players.push(player);

        console.log(socket.id, "joined game room", roomId, `[${room.players.length}/${room.maxPlayers}]`);
        socket.to(roomId).emit(EVENTS.ALERT_INFO, `${player.displayName}がゲームに参加しました (${room.players.length}/${room.maxPlayers})`);
        io.to(roomId).emit(EVENTS.GAME_UPDATE_LATEST, room.latestWord());
        io.to(socket.id).emit(EVENTS.ROOM_JOIN_ACCEPT);

        emitPlayerData(roomId);
        updateActivity(player);
        startInactivityCheck(socket, room, player);
    };

    const handleLeaveRoom = (socket) => {
        socket.disconnect();
    };

    const handleSubmit = (socket, payload) => {
        const { roomId, playerId } = socket.data;
        const room = getRoom(roomId);
        if (!room) {
            return socket.disconnect();
        }

        const msg = typeof payload?.msg === "string" ? payload.msg.trim() : "";
        if (msg.length > MAX_WORD_LENGTH) {
            return socket.emit(EVENTS.ALERT_WARN, "単語が長すぎます！");
        }

        const result = room.submit(playerId, msg);
        if (!result.ok) {
            return socket.emit(EVENTS.ALERT_WARN, result.reason ?? "エラーが発生しました");
        }

        const hiragana = room.accept(msg);
        io.to(roomId).emit(EVENTS.GAME_ADD_HISTORY, hiragana);
        io.to(roomId).emit(EVENTS.GAME_UPDATE_LATEST, hiragana);
        emitPlayerData(roomId);

        if (!hiragana.endsWith("ん")) {
            return;
        }

        const loserName = getPlayer(playerId).player?.displayName;
        if (!loserName) {
            console.warn("Loser name could not be resolved:", playerId);
            return;
        }
        io.to(roomId).emit(EVENTS.ALERT_INFO, `残念！${loserName} さんの負けです`);
        io.to(roomId).emit(EVENTS.GAME_NOT_YOUR_TURN);

        const hostSocketId = room.players[0]?.sockets[0];
        if (hostSocketId) {
            io.to(hostSocketId).emit(EVENTS.ROOM_RESET_ACTIVE);
            io.to(roomId).except(hostSocketId).emit(EVENTS.GAME_PLZ_WAIT);
        } else {
            io.to(roomId).emit(EVENTS.GAME_PLZ_WAIT);
        }
    };

    const handleReset = (socket) => {
        const { roomId } = socket.data;
        const room = getRoom(roomId);
        if (!room) {
            return;
        }
        if (room.players.length !== 1 && !room.latestWord().endsWith("ん")) {
            return;
        }

        room.wordInit();
        io.to(roomId).emit(EVENTS.GAME_UPDATE_LATEST, room.latestWord());
        io.to(roomId).emit(EVENTS.ALERT_INFO, "履歴をリセットしました！");
        emitPlayerData(roomId);
        room.players.forEach(updateActivity);
        io.to(roomId).emit(EVENTS.GAME_RESET_OK);
    };

    const handleDisconnect = (socket) => {
        const { roomId, playerId } = socket.data;
        if (!roomId || !playerId) {
            return;
        }

        const room = getRoom(roomId);
        const pidChk = getPlayer(playerId);
        const player = pidChk.isValid ? pidChk.player : undefined;
        if (!room || !player) {
            return;
        }

        if (socket.data.as === USER_ROLE.SPECTATOR) {
            console.log(socket.id, "(spectator) left room", roomId, `[${room.players.length}/${room.maxPlayers}]`);
            return;
        }
        if (socket.data.as !== USER_ROLE.PLAYER) {
            return;
        }

        if (socket.data.checkActiveLoop) {
            clearInterval(socket.data.checkActiveLoop);
            socket.data.checkActiveLoop = undefined;
        }

        const leaveResponse = room.leave(socket.id, player);
        if (leaveResponse.ok) {
            console.log(socket.id, "left room", roomId, `[${room.players.length}/${room.maxPlayers}]`);
            io.to(roomId).emit(EVENTS.ALERT_INFO, `${player.displayName}が退室しました`);
            emitPlayerData(roomId);
        }

        if (room.players.length === 0) {
            room.roomInit();
            io.to(roomId).emit(EVENTS.ALERT_INFO, "ゲームを初期化しました");
            io.to(roomId).emit(EVENTS.GAME_UPDATE_LATEST, room.latestWord());
            setTimeout(() => {
                if (room.players.length !== 0) {
                    return;
                }
                io.to(roomId).emit(EVENTS.ALERT_INFO, "しばらくの間、参加者が居なかったため、ルームが削除されました。");
                room.delete();
            }, ROOM_DELETE_DELAY_MS);
            return;
        }

        if (room.players.length === 1) {
            const hostSocketId = room.players[0].sockets[0];
            if (hostSocketId) {
                io.to(hostSocketId).emit(EVENTS.ROOM_RESET_ACTIVE);
            }
        }
    };

    io.on("connection", (socket) => {
        socket.on(EVENTS.ROOM_JOIN_SPECTATOR, (payload) => handleJoinSpectator(socket, payload));
        socket.on(EVENTS.ROOM_JOIN_PLAYER, () => handleJoinRoom(socket));
        socket.on(EVENTS.ROOM_LEAVE, () => handleLeaveRoom(socket));
        socket.on(EVENTS.GAME_SUBMIT, (payload) => handleSubmit(socket, payload));
        socket.on(EVENTS.GAME_RESET_HISTORY, () => handleReset(socket));
        socket.on("disconnect", () => handleDisconnect(socket));
    });
};
