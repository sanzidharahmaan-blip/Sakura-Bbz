const fs = require("fs-extra");
const path = require("path");
const stats = require("../stats.js");
const nullAndUndefined = [undefined, null];

// Spam dedupe: same user + same command + same args within 3s -> only the
// first runs, repeats are silently ignored (no reply, no added delay).
// Different commands or different args or different users always run.
// Recorded before the command runs so concurrent repeats are blocked too
// (the existing countDown only starts after a command finishes and replies
// a "waiting" message, which is itself extra spam).
const SPAM_DEDUPE_WINDOW_MS = 3000;
const spamDedupeSeen = new Map();
function isSpamDuplicate(key, now = Date.now()) {
	const last = spamDedupeSeen.get(key);
	if (last !== undefined && now - last < SPAM_DEDUPE_WINDOW_MS)
		return true;
	spamDedupeSeen.set(key, now);
	if (spamDedupeSeen.size > 5000) {
		for (const [k, t] of spamDedupeSeen)
			if (now - t >= SPAM_DEDUPE_WINDOW_MS)
				spamDedupeSeen.delete(k);
	}
	return false;
}
// const { config } = global.GoatBot;
// const { utils } = global;

// Receipt gate: read/delivered receipts only for real incoming messages
// (type "message" / "message_reply" with a messageID, not our own, not
// E2EE, not a stale backlog replay). Previously every event except
// typ/presence fired both receipts — reactions, read_receipts, unsends,
// edits, admin/log events and our own messages included — hundreds of
// receipt calls per run against a handful of commands (receipt storm).
const RECEIPT_READ_WINDOW_MS = 5000; // markAsRead(thread) covers the whole
// thread up to now, so coalesce bursts: at most one per thread per window,
// with one trailing call if more messages arrived inside the window.
const RECEIPT_STALE_MS = 15 * 60 * 1000; // backlog replays older than this
// were already seen/delivered long ago; re-receipting them is pure noise.
const receiptDeliveredSeen = new Map(); // "threadID|messageID" -> ts
const receiptLastReadAt = new Map(); // threadID -> ts of last markAsRead
const receiptPendingRead = new Map(); // threadID -> trailing timer

function isRealMessageEvent(event, botID) {
	if (!event || event.isE2EE)
		return false;
	if (event.type !== "message" && event.type !== "message_reply")
		return false;
	if (!event.threadID || !event.messageID)
		return false;
	const senderID = event.senderID || event.userID || event.author;
	if (botID && senderID && String(senderID) === String(botID))
		return false; // our own message echo — nothing to receipt
	const ts = Number(event.timestamp);
	if (Number.isFinite(ts) && ts > 0) {
		const tsMs = ts < 1e12 ? ts * 1000 : ts; // seconds vs ms
		if (Date.now() - tsMs > RECEIPT_STALE_MS)
			return false;
	}
	return true;
}

// Delivered receipts are per-message: claim each messageID exactly once.
function claimDeliveredReceipt(threadID, messageID, now = Date.now()) {
	const key = `${threadID}|${messageID}`;
	if (receiptDeliveredSeen.has(key))
		return false;
	receiptDeliveredSeen.set(key, now);
	if (receiptDeliveredSeen.size > 5000) {
		for (const [k, t] of receiptDeliveredSeen)
			if (now - t > RECEIPT_STALE_MS)
				receiptDeliveredSeen.delete(k);
	}
	return true;
}

function fireMarkAsRead(api, threadID) {
	try {
		Promise.resolve(api.markAsRead(threadID)).catch(() => {});
	} catch { }
}

// Returns true if a receipt was sent now, false if coalesced into the
// trailing call (or no api). Bursts in one thread collapse to <=1/window.
function markAsReadCoalesced(api, threadID, now = Date.now()) {
	if (!api || typeof api.markAsRead !== "function" || !threadID)
		return false;
	const last = receiptLastReadAt.get(threadID) || 0;
	if (now - last >= RECEIPT_READ_WINDOW_MS) {
		receiptLastReadAt.set(threadID, now);
		fireMarkAsRead(api, threadID);
		return true;
	}
	if (!receiptPendingRead.has(threadID)) {
		const timer = setTimeout(() => {
			receiptPendingRead.delete(threadID);
			receiptLastReadAt.set(threadID, Date.now());
			fireMarkAsRead(api, threadID);
		}, RECEIPT_READ_WINDOW_MS - (now - last));
		if (timer.unref)
			timer.unref();
		receiptPendingRead.set(threadID, timer);
	}
	return false;
}

function getType(obj) {
	return Object.prototype.toString.call(obj).slice(8, -1);
}

function getRole(threadData, senderID) {
	const adminBot = global.GoatBot.config.adminBot || [];
	if (!senderID)
		return 0;
	const adminBox = threadData ? threadData.adminIDs || [] : [];
	return adminBot.includes(senderID) ? 2 : adminBox.includes(senderID) ? 1 : 0;
}

function getText(type, reason, time, targetID, lang) {
	const utils = global.utils;
	if (type == "userBanned")
		return utils.getText({ lang, head: "handlerEvents" }, "userBanned", reason, time, targetID);
	else if (type == "threadBanned")
		return utils.getText({ lang, head: "handlerEvents" }, "threadBanned", reason, time, targetID);
	else if (type == "onlyAdminBox")
		return utils.getText({ lang, head: "handlerEvents" }, "onlyAdminBox");
	else if (type == "onlyAdminBot")
		return utils.getText({ lang, head: "handlerEvents" }, "onlyAdminBot");
}

function replaceShortcutInLang(text, prefix, commandName) {
	return text
		.replace(/\{(?:p|prefix)\}/g, prefix)
		.replace(/\{(?:n|name)\}/g, commandName)
		.replace(/\{pn\}/g, `${prefix}${commandName}`);
}

function getRoleConfig(utils, command, isGroup, threadData, commandName) {
	let roleConfig;
	if (utils.isNumber(command.config.role)) {
		roleConfig = {
			onStart: command.config.role
		};
	}
	else if (typeof command.config.role == "object" && !Array.isArray(command.config.role)) {
		if (!command.config.role.onStart)
			command.config.role.onStart = 0;
		roleConfig = command.config.role;
	}
	else {
		roleConfig = {
			onStart: 0
		};
	}

	if (isGroup)
		roleConfig.onStart = threadData.data.setRole?.[commandName] ?? roleConfig.onStart;

	for (const key of ["onChat", "onStart", "onReaction", "onReply"]) {
		if (roleConfig[key] == undefined)
			roleConfig[key] = roleConfig.onStart;
	}

	return roleConfig;
	// {
	// 	onChat,
	// 	onStart,
	// 	onReaction,
	// 	onReply
	// }
}

// Silent ban/admin check: onChat/onFirstChat/onReply/onReaction paths
// pass { silent: true } — a banned or non-admin user chatting normally
// must not make the bot send a "banned / only admin" reply to every
// message (pure send volume). Only a real command (onStart) notifies,
// and even then the same notice to the same user/thread is deduped for
// 10 minutes so repeat commands don't repeat the warning.
const BAN_NOTI_DEDUPE_MS = 10 * 60 * 1000;
const banNotiSeen = new Map(); // "type|senderID|threadID" -> ts
function shouldNotifyBan(type, senderID, threadID, silent, now = Date.now()) {
	if (silent)
		return false;
	const key = `${type}|${senderID}|${threadID}`;
	const last = banNotiSeen.get(key);
	if (last !== undefined && now - last < BAN_NOTI_DEDUPE_MS)
		return false;
	banNotiSeen.set(key, now);
	if (banNotiSeen.size > 5000) {
		for (const [k, t] of banNotiSeen)
			if (now - t >= BAN_NOTI_DEDUPE_MS)
				banNotiSeen.delete(k);
	}
	return true;
}

function isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, lang, { silent = false } = {}) {
	const config = global.GoatBot.config;
	const { adminBot, hideNotiMessage } = config;

	// check if user banned
	const infoBannedUser = userData.banned;
	if (infoBannedUser.status == true) {
		const { reason, date } = infoBannedUser;
		if (hideNotiMessage.userBanned == false && shouldNotifyBan("userBanned", senderID, threadID, silent))
			message.reply(getText("userBanned", reason, date, senderID, lang));
		return true;
	}

	// check if only admin bot
	if (
		config.adminOnly.enable == true
		&& !adminBot.includes(senderID)
		&& !config.adminOnly.ignoreCommand.includes(commandName)
	) {
		if (hideNotiMessage.adminOnly == false && shouldNotifyBan("adminOnly", senderID, threadID, silent))
			message.reply(getText("onlyAdminBot", null, null, null, lang));
		return true;
	}

	// ==========    Check Thread    ========== //
	if (isGroup == true) {
		if (
			threadData.data.onlyAdminBox === true
			&& !threadData.adminIDs.includes(senderID)
			&& !(threadData.data.ignoreCommanToOnlyAdminBox || []).includes(commandName)
		) {
			// check if only admin box
			if (!threadData.data.hideNotiMessageOnlyAdminBox && shouldNotifyBan("onlyAdminBox", senderID, threadID, silent))
				message.reply(getText("onlyAdminBox", null, null, null, lang));
			return true;
		}

		// check if thread banned
		const infoBannedThread = threadData.banned;
		if (infoBannedThread.status == true) {
			const { reason, date } = infoBannedThread;
			if (hideNotiMessage.threadBanned == false && shouldNotifyBan("threadBanned", senderID, threadID, silent))
				message.reply(getText("threadBanned", reason, date, threadID, lang));
			return true;
		}
	}
	return false;
}


function createGetText2(langCode, pathCustomLang, prefix, command) {
	const commandType = command.config.countDown ? "command" : "command event";
	const commandName = command.config.name;
	let customLang = {};
	let getText2 = () => { };
	if (fs.existsSync(pathCustomLang))
		customLang = require(pathCustomLang)[commandName]?.text || {};
	if (command.langs || customLang || {}) {
		getText2 = function (key, ...args) {
			let lang = command.langs?.[langCode]?.[key] || customLang[key] || "";
			lang = replaceShortcutInLang(lang, prefix, commandName);
			for (let i = args.length - 1; i >= 0; i--)
				lang = lang.replace(new RegExp(`%${i + 1}`, "g"), args[i]);
			return lang || `❌ Can't find text on language "${langCode}" for ${commandType} "${commandName}" with key "${key}"`;
		};
	}
	return getText2;
}

module.exports = function (api, threadModel, userModel, dashBoardModel, globalModel, usersData, threadsData, dashBoardData, globalData) {
	return async function (event, message) {

		const { utils, client, GoatBot } = global;
		const { getPrefix, removeHomeDir, log, getTime } = utils;
		const { config, configCommands: { envGlobal, envCommands, envEvents } } = GoatBot;
		const { autoRefreshThreadInfoFirstTime } = config.database;
		let { hideNotiMessage = {} } = config;

		const { body, messageID, threadID, isGroup } = event;

		// Check if has threadID
		if (!threadID)
			return;

		const senderID = event.userID || event.senderID || event.author;

		let threadData = global.db.allThreadData.find(t => t.threadID == threadID);
		let userData = global.db.allUserData.find(u => u.userID == senderID);

		if (!userData && !isNaN(senderID)) {
			try {
				userData = await usersData.create(senderID);
			}
			catch (err) {
				// Info fetch (HTTP GraphQL) can be login_blocked while MQTT
				// works — never let that kill command handling/reply.
				log.warn("DATABASE", `usersData.create(${senderID}) failed (${err.error || err.name || err.message}) — using fallback userData`);
				userData = null;
			}
		}

		// E2EE threads aren't queryable via getThreadInfo/Graph API — that's
		// what was hanging command processing forever. Skip DB thread
		// creation for them and use safe defaults instead (same pattern as
		// ST-BOT's working E2EE implementation).
		if (event.isE2EE) {
			if (!threadData)
				threadData = { settings: {}, data: {}, adminIDs: [], members: [], banned: { status: false } };
			if (!userData)
				userData = { userID: senderID, name: "", exp: 0, money: 0, banned: { status: false }, settings: {}, data: {} };
		}
		else {
			if (!threadData && !isNaN(threadID)) {
				try {
					threadData = await threadsData.create(threadID);
				}
				catch (err) {
					log.warn("DATABASE", `threadsData.create(${threadID}) failed (${err.error || err.name || err.message}) — using fallback threadData`);
					threadData = null;
				}
				global.db.receivedTheFirstMessage[threadID] = true;
			}
			else if (threadData) {
				if (
					autoRefreshThreadInfoFirstTime === true
					&& !global.db.receivedTheFirstMessage[threadID]
				) {
					global.db.receivedTheFirstMessage[threadID] = true;
					try {
						threadData = await threadsData.refreshInfo(threadID) || threadData;
					}
					catch (err) {
						log.warn("DATABASE", `threadsData.refreshInfo(${threadID}) failed (${err.error || err.name || err.message}) — keeping existing threadData`);
					}
				}
			}
		}

		// Normalize fallback/existing records so command handling never
		// crashes on missing fields (prefix/lang/admins/banned/settings).
		if (!threadData)
			threadData = { threadID, threadName: null, settings: {}, data: {}, adminIDs: [], members: [], banned: { status: false }, isGroup: !!isGroup };
		threadData.settings = threadData.settings || {};
		threadData.data = threadData.data || {};
		threadData.adminIDs = threadData.adminIDs || [];
		threadData.members = threadData.members || [];
		threadData.banned = threadData.banned || { status: false };
		if (!userData)
			userData = { userID: senderID, name: "Facebook User", exp: 0, money: 0, banned: { status: false }, settings: {}, data: {} };
		userData.banned = userData.banned || { status: false };
		userData.settings = userData.settings || {};
		userData.data = userData.data || {};

		if (typeof threadData.settings.hideNotiMessage == "object")
			hideNotiMessage = threadData.settings.hideNotiMessage;

		// Receipts: real incoming messages only (see receipt gate at top).
		// Reactions / read_receipts / unsends / edits / log events / our own
		// echoes / stale backlog replays get NO receipt. Fire-and-forget so
		// it never adds latency to the actual reply.
		const receiptEveryEvent = config.optionsFca && config.optionsFca.receiptMode === "every-event"
			&& event && event.type !== "typ" && event.type !== "presence" && !!threadID;
		if (receiptEveryEvent || isRealMessageEvent(event, GoatBot.botID || global.botID)) {
			// Read/seen: respects the existing `autoseen` on/off toggle
			// (scripts/cmds/autoseen.js), coalesced per thread so a busy
			// group collapses to at most one markAsRead per window
			// instead of one per message.
			try {
				const autoseenPath = path.join(__dirname, "..", "..", "scripts/cmds/cache/autoseen.json");
				const autoseenOn = !fs.existsSync(autoseenPath) || (fs.readJsonSync(autoseenPath, { throws: false }) || { status: true }).status !== false;
				if (autoseenOn)
					markAsReadCoalesced(api, threadID);
			} catch { }

			// Delivered: only when config.optionsFca.autoMarkDelivery is
			// explicitly true (it is false in config.json — previously this
			// handler ignored that and sent a delivered HTTP POST for
			// nearly every event anyway). Each messageID claimed once.
			if (config.optionsFca && config.optionsFca.autoMarkDelivery === true
				&& typeof api.markAsDelivered === "function"
				&& event.messageID && claimDeliveredReceipt(threadID, event.messageID)) {
				try {
					Promise.resolve(api.markAsDelivered(threadID, event.messageID)).catch(() => {});
				} catch { }
			}
		}

		// Typing indicator for plain chat is intentionally not shown here —
		// only commands get a typing indicator, driven by fca's humanizer
		// middleware for the exact reaction-delay window before this
		// handler even runs. Showing typing on every ordinary message
		// (like two friends chatting) doesn't read as natural.

		const prefix = event.isE2EE ? config.prefix : getPrefix(threadID);
		const role = getRole(threadData, senderID);
		const parameters = {
			api, usersData, threadsData, message, event,
			userModel, threadModel, prefix, dashBoardModel,
			globalModel, dashBoardData, globalData, envCommands,
			envEvents, envGlobal, role,
			removeCommandNameFromBody: function removeCommandNameFromBody(body_, prefix_, commandName_) {
				if ([body_, prefix_, commandName_].every(x => nullAndUndefined.includes(x)))
					throw new Error("Please provide body, prefix and commandName to use this function, this function without parameters only support for onStart");
				for (let i = 0; i < arguments.length; i++)
					if (typeof arguments[i] != "string")
						throw new Error(`The parameter "${i + 1}" must be a string, but got "${getType(arguments[i])}"`);

				return body_.replace(new RegExp(`^${prefix_}(\\s+|)${commandName_}`, "i"), "").trim();
			}
		};
		const langCode = threadData.data.lang || config.language || "en";

		function createMessageSyntaxError(commandName) {
			message.SyntaxError = async function () {
				return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "commandSyntaxError", prefix, commandName));
			};
		}

		/*
			+-----------------------------------------------+
			|							 WHEN CALL COMMAND								|
			+-----------------------------------------------+
		*/
		let isUserCallCommand = false;
		async function onStart() {
			// —————————————— CHECK USE BOT —————————————— //
			if (!body) return;

			// ══════════ NO PREFIX SYSTEM ══════════
			const noPrefixEnable = global.GoatBot.config.noPrefix?.enable === true;
			const isAdminBot = (global.GoatBot.config.adminBot || []).includes(senderID);

			let usedPrefix = prefix;
			let bodyToParse = body;

			if (body.startsWith(prefix)) {
				bodyToParse = body;
				usedPrefix = prefix;
			} else if (noPrefixEnable && isAdminBot) {
				const possibleCmd = body.trim().split(/ +/)[0].toLowerCase();
				const cmdExists = GoatBot.commands.has(possibleCmd) || GoatBot.commands.has(GoatBot.aliases.get(possibleCmd));
				if (!cmdExists) return;
				usedPrefix = "";
				bodyToParse = body;
			} else {
				return;
			}
			// ═════════════════════════════════════

			const dateNow = Date.now();
			const args = bodyToParse.slice(usedPrefix.length).trim().split(/ +/);
			// ————————————  CHECK HAS COMMAND ——————————— //
			let commandName = args.shift().toLowerCase();
			let command = GoatBot.commands.get(commandName) || GoatBot.commands.get(GoatBot.aliases.get(commandName));
			// ———————— CHECK ALIASES SET BY GROUP ———————— //
			const aliasesData = threadData.data.aliases || {};
			for (const cmdName in aliasesData) {
				if (aliasesData[cmdName].includes(commandName)) {
					command = GoatBot.commands.get(cmdName);
					break;
				}
			}
			// ————————————— SET COMMAND NAME ————————————— //
			if (command)
				commandName = command.config.name;
			// ——————— FUNCTION REMOVE COMMAND NAME ———————— //
			function removeCommandNameFromBody(body_, prefix_, commandName_) {
				if (arguments.length) {
					if (typeof body_ != "string")
						throw new Error(`The first argument (body) must be a string, but got "${getType(body_)}"`);
					if (typeof prefix_ != "string")
						throw new Error(`The second argument (prefix) must be a string, but got "${getType(prefix_)}"`);
					if (typeof commandName_ != "string")
						throw new Error(`The third argument (commandName) must be a string, but got "${getType(commandName_)}"`);

					return body_.replace(new RegExp(`^${prefix_}(\\s+|)${commandName_}`, "i"), "").trim();
				}
				else {
					return body.replace(new RegExp(`^${usedPrefix}(\\s+|)${commandName}`, "i"), "").trim();
				}
			}
			// —————  CHECK BANNED OR ONLY ADMIN BOX  ————— //
			if (isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, langCode))
				return;
				if (!command) {
				if (!hideNotiMessage.commandNotFound && (!commandName || commandName.trim() === ""))
					return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "prefixOnly", prefix));
				if (!hideNotiMessage.commandNotFound && commandName) {
					const input = commandName.toLowerCase();
					const allCommands = Array.from(GoatBot.commands.keys());
					function levenDist(a, b) {
						const m = a.length, n = b.length;
						const dp = Array.from({length: m+1}, (_, i) => Array.from({length: n+1}, (_, j) => i||j));
						for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
							dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
						return dp[m][n];
					}
					const scored = allCommands.map(cmd => {
						const c = cmd.toLowerCase();
						const substringBonus = input.includes(c) || c.includes(input) ? -100 : 0;
						return { cmd, score: levenDist(input, c) + substringBonus };
					});
					scored.sort((a, b) => a.score - b.score);
					const bestScore = scored[0].score;
					const top = scored.filter(s => s.score <= bestScore + 1).slice(0, 3).map(s => `› ${prefix}${s.cmd}`);
					return await message.reply(
						utils.getText({ lang: langCode, head: "handlerEvents" }, "commandNotFoundSuggestion", top.join("\n"), prefix)
					);
				} else return true;
			}
			// ————————————— CHECK PERMISSION ———————————— //
			const roleConfig = getRoleConfig(utils, command, isGroup, threadData, commandName);
			const needRole = roleConfig.onStart;

			if (needRole > role) {
				if (!hideNotiMessage.needRoleToUseCmd) {
					if (needRole == 1)
						return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "onlyAdmin", commandName));
					else if (needRole == 2)
						return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "onlyAdminBot2", commandName));
				}
				else {
					return true;
				}
			}
			// ——————————————— spam dedupe ——————————————— //
			// Same user, same command, same args within 3s: ignore silently.
			if (isSpamDuplicate(`${senderID}|${commandName}|${args.join(" ").toLowerCase()}`))
				return;
			// ———————————————— countDown ———————————————— //
			if (!client.countDown[commandName])
				client.countDown[commandName] = {};
			const timestamps = client.countDown[commandName];
			let getCoolDown = command.config.countDown;
			if (!getCoolDown && getCoolDown != 0 || isNaN(getCoolDown))
				getCoolDown = 1;
			const cooldownCommand = getCoolDown * 1000;
			if (timestamps[senderID]) {
				const expirationTime = timestamps[senderID] + cooldownCommand;
				if (dateNow < expirationTime)
					return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "waitingForCommand", ((expirationTime - dateNow) / 1000).toString().slice(0, 3)));
			}
			// ——————————————— RUN COMMAND ——————————————— //
			const time = getTime("DD/MM/YYYY HH:mm:ss");
			isUserCallCommand = true;
			try { stats.recordCommand(commandName); } catch { }
			try {
				// analytics command call
				(async () => {
					const analytics = await globalData.get("analytics", "data", {});
					if (!analytics[commandName])
						analytics[commandName] = 0;
					analytics[commandName]++;
					await globalData.set("analytics", analytics, "data");
				})();

				createMessageSyntaxError(commandName);
				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/cmds/${langCode}.js`, prefix, command);
				await command.onStart({
					...parameters,
					args,
					commandName,
					getLang: getText2,
					removeCommandNameFromBody
				});
				timestamps[senderID] = dateNow;
				log.info("CALL COMMAND", `${commandName} | ${userData.name} | ${senderID} | ${threadID} | ${args.join(" ")}`);
			}
			catch (err) {
				try { stats.recordError(`command:${commandName}`); } catch { }
				log.err("CALL COMMAND", `An error occurred when calling the command ${commandName}`, err);
				return await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
			}
		}


		/*
		 +------------------------------------------------+
		 |                    ON CHAT                     |
		 +------------------------------------------------+
		*/
		async function onChat() {
			const allOnChat = GoatBot.onChat || [];
			const args = body ? body.split(/ +/) : [];
			for (const key of allOnChat) {
				const command = GoatBot.commands.get(key);
				if (!command)
					continue;
				const commandName = command.config.name;

				// —————————————— CHECK PERMISSION —————————————— //
				const roleConfig = getRoleConfig(utils, command, isGroup, threadData, commandName);
				const needRole = roleConfig.onChat;
				if (needRole > role)
					continue;

				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/cmds/${langCode}.js`, prefix, command);
				const time = getTime("DD/MM/YYYY HH:mm:ss");
				createMessageSyntaxError(commandName);

				if (typeof command.onChat != "function") {
					// A single broken command must not abort the whole onChat
					// chain for every message.
					if (!global.GoatBot._onChatBrokenLogged) global.GoatBot._onChatBrokenLogged = new Set();
					if (!global.GoatBot._onChatBrokenLogged.has(commandName)) {
						global.GoatBot._onChatBrokenLogged.add(commandName);
						log.err("ON CHAT", `command "${commandName}" registered onChat but exports no onChat function — skipping`);
					}
					continue;
				}

				if (getType(command.onChat) == "Function") {
					const defaultOnChat = command.onChat;
					// convert to AsyncFunction
					command.onChat = async function () {
						return defaultOnChat(...arguments);
					};
				}

				command.onChat({
					...parameters,
					isUserCallCommand,
					args,
					commandName,
					getLang: getText2
				})
					.then(async (handler) => {
						if (typeof handler == "function") {
							if (isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, langCode, { silent: true }))
								return;
							try {
								await handler();
								log.info("onChat", `${commandName} | ${userData.name} | ${senderID} | ${threadID} | ${args.join(" ")}`);
							}
							catch (err) {
								await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred2", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
							}
						}
					})
					.catch(err => {
						log.err("onChat", `An error occurred when calling the command onChat ${commandName}`, err);
					});
			}
		}


		/*
		 +------------------------------------------------+
		 |                   ON ANY EVENT                 |
		 +------------------------------------------------+
		*/
		async function onAnyEvent() {
			const allOnAnyEvent = GoatBot.onAnyEvent || [];
			let args = [];
			if (typeof event.body == "string" && event.body.startsWith(prefix))
				args = event.body.split(/ +/);

			for (const key of allOnAnyEvent) {
				if (typeof key !== "string")
					continue;
				const command = GoatBot.commands.get(key);
				if (!command)
					continue;
				const commandName = command.config.name;
				const time = getTime("DD/MM/YYYY HH:mm:ss");
				createMessageSyntaxError(commandName);

				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/events/${langCode}.js`, prefix, command);

				if (getType(command.onAnyEvent) == "Function") {
					const defaultOnAnyEvent = command.onAnyEvent;
					// convert to AsyncFunction
					command.onAnyEvent = async function () {
						return defaultOnAnyEvent(...arguments);
					};
				}

				command.onAnyEvent({
					...parameters,
					args,
					commandName,
					getLang: getText2
				})
					.then(async (handler) => {
						if (typeof handler == "function") {
							try {
								await handler();
								log.info("onAnyEvent", `${commandName} | ${senderID} | ${userData.name} | ${threadID}`);
							}
							catch (err) {
								message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred7", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
								log.err("onAnyEvent", `An error occurred when calling the command onAnyEvent ${commandName}`, err);
							}
						}
					})
					.catch(err => {
						log.err("onAnyEvent", `An error occurred when calling the command onAnyEvent ${commandName}`, err);
					});
			}
		}

		/*
		 +------------------------------------------------+
		 |                  ON FIRST CHAT                 |
		 +------------------------------------------------+
		*/
		async function onFirstChat() {
			const allOnFirstChat = GoatBot.onFirstChat || [];
			const args = body ? body.split(/ +/) : [];

			for (const itemOnFirstChat of allOnFirstChat) {
				const { commandName, threadIDsChattedFirstTime } = itemOnFirstChat;
				if (threadIDsChattedFirstTime.includes(threadID))
					continue;
				const command = GoatBot.commands.get(commandName);
				if (!command)
					continue;

				itemOnFirstChat.threadIDsChattedFirstTime.push(threadID);
				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/cmds/${langCode}.js`, prefix, command);
				const time = getTime("DD/MM/YYYY HH:mm:ss");
				createMessageSyntaxError(commandName);

				if (getType(command.onFirstChat) == "Function") {
					const defaultOnFirstChat = command.onFirstChat;
					// convert to AsyncFunction
					command.onFirstChat = async function () {
						return defaultOnFirstChat(...arguments);
					};
				}

				command.onFirstChat({
					...parameters,
					isUserCallCommand,
					args,
					commandName,
					getLang: getText2
				})
					.then(async (handler) => {
						if (typeof handler == "function") {
							if (isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, langCode, { silent: true }))
								return;
							try {
								await handler();
								log.info("onFirstChat", `${commandName} | ${userData.name} | ${senderID} | ${threadID} | ${args.join(" ")}`);
							}
							catch (err) {
								await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred2", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
							}
						}
					})
					.catch(err => {
						log.err("onFirstChat", `An error occurred when calling the command onFirstChat ${commandName}`, err);
					});
			}
		}


		/* 
		 +------------------------------------------------+
		 |                    ON REPLY                    |
		 +------------------------------------------------+
		*/
		async function onReply() {
			if (!event.messageReply)
				return;
			const { onReply } = GoatBot;
			const Reply = onReply.get(event.messageReply.messageID);
			if (!Reply)
				return;
			Reply.delete = () => onReply.delete(messageID);
			const commandName = Reply.commandName;
			if (!commandName) {
				message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "cannotFindCommandName"));
				return log.err("onReply", `Can't find command name to execute this reply!`, Reply);
			}
			const command = GoatBot.commands.get(commandName);
			if (!command) {
				message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "cannotFindCommand", commandName));
				return log.err("onReply", `Command "${commandName}" not found`, Reply);
			}

			// —————————————— CHECK PERMISSION —————————————— //
			const roleConfig = getRoleConfig(utils, command, isGroup, threadData, commandName);
			const needRole = roleConfig.onReply;
			if (needRole > role)
				return true; // silent: a reply is not a command, no warning send

			const getText2 = createGetText2(langCode, `${process.cwd()}/languages/cmds/${langCode}.js`, prefix, command);
			const time = getTime("DD/MM/YYYY HH:mm:ss");
			try {
				if (!command)
					throw new Error(`Cannot find command with commandName: ${commandName}`);
				const args = body ? body.split(/ +/) : [];
				createMessageSyntaxError(commandName);
				if (isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, langCode, { silent: true }))
					return;
				await command.onReply({
					...parameters,
					Reply,
					args,
					commandName,
					getLang: getText2
				});
				log.info("onReply", `${commandName} | ${userData.name} | ${senderID} | ${threadID} | ${args.join(" ")}`);
			}
			catch (err) {
				log.err("onReply", `An error occurred when calling the command onReply ${commandName}`, err);
				await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred3", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
			}
		}


		/*
		 +------------------------------------------------+
		 |                   ON REACTION                  |
		 +------------------------------------------------+
		*/
		async function onReaction() {
			const { onReaction } = GoatBot;
			const Reaction = onReaction.get(messageID);
			if (!Reaction)
				return;
			Reaction.delete = () => onReaction.delete(messageID);
			const commandName = Reaction.commandName;
			if (!commandName) {
				message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "cannotFindCommandName"));
				return log.err("onReaction", `Can't find command name to execute this reaction!`, Reaction);
			}
			const command = GoatBot.commands.get(commandName);
			if (!command) {
				message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "cannotFindCommand", commandName));
				return log.err("onReaction", `Command "${commandName}" not found`, Reaction);
			}

			// —————————————— CHECK PERMISSION —————————————— //
			const roleConfig = getRoleConfig(utils, command, isGroup, threadData, commandName);
			const needRole = roleConfig.onReaction;
			if (needRole > role)
				return true; // silent: a reaction is not a command, no warning send
			// —————————————————————————————————————————————— //

			const time = getTime("DD/MM/YYYY HH:mm:ss");
			try {
				if (!command)
					throw new Error(`Cannot find command with commandName: ${commandName}`);
				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/cmds/${langCode}.js`, prefix, command);
				const args = [];
				createMessageSyntaxError(commandName);
				if (isBannedOrOnlyAdmin(userData, threadData, senderID, threadID, isGroup, commandName, message, langCode, { silent: true }))
					return;
				await command.onReaction({
					...parameters,
					Reaction,
					args,
					commandName,
					getLang: getText2
				});
				log.info("onReaction", `${commandName} | ${userData.name} | ${senderID} | ${threadID} | ${event.reaction}`);
			}
			catch (err) {
				log.err("onReaction", `An error occurred when calling the command onReaction ${commandName}`, err);
				await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred4", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
			}
		}


		/*
		 +------------------------------------------------+
		 |                 EVENT COMMAND                  |
		 +------------------------------------------------+
		*/
		async function handlerEvent() {
			const { author } = event;
			const allEventCommand = GoatBot.eventCommands.entries();
			for (const [key] of allEventCommand) {
				const getEvent = GoatBot.eventCommands.get(key);
				if (!getEvent)
					continue;
				const commandName = getEvent.config.name;
				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/events/${langCode}.js`, prefix, getEvent);
				const time = getTime("DD/MM/YYYY HH:mm:ss");
				try {
					const handler = await getEvent.onStart({
						...parameters,
						commandName,
						getLang: getText2
					});
					if (typeof handler == "function") {
						await handler();
						log.info("EVENT COMMAND", `Event: ${commandName} | ${author} | ${userData.name} | ${threadID}`);
					}
				}
				catch (err) {
					log.err("EVENT COMMAND", `An error occurred when calling the command event ${commandName}`, err);
					await message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred5", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
				}
			}
		}


		/*
		 +------------------------------------------------+
		 |                    ON EVENT                    |
		 +------------------------------------------------+
		*/
		async function onEvent() {
			const allOnEvent = GoatBot.onEvent || [];
			const args = [];
			const { author } = event;
			for (const key of allOnEvent) {
				if (typeof key !== "string")
					continue;
				const command = GoatBot.commands.get(key);
				if (!command)
					continue;
				const commandName = command.config.name;
				const time = getTime("DD/MM/YYYY HH:mm:ss");
				createMessageSyntaxError(commandName);

				const getText2 = createGetText2(langCode, `${process.cwd()}/languages/events/${langCode}.js`, prefix, command);

				if (getType(command.onEvent) == "Function") {
					const defaultOnEvent = command.onEvent;
					// convert to AsyncFunction
					command.onEvent = async function () {
						return defaultOnEvent(...arguments);
					};
				}

				command.onEvent({
					...parameters,
					args,
					commandName,
					getLang: getText2
				})
					.then(async (handler) => {
						if (typeof handler == "function") {
							try {
								await handler();
								log.info("onEvent", `${commandName} | ${author} | ${userData.name} | ${threadID}`);
							}
							catch (err) {
								message.reply(utils.getText({ lang: langCode, head: "handlerEvents" }, "errorOccurred6", time, commandName, removeHomeDir(err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : JSON.stringify(err, null, 2))));
								log.err("onEvent", `An error occurred when calling the command onEvent ${commandName}`, err);
							}
						}
					})
					.catch(err => {
						log.err("onEvent", `An error occurred when calling the command onEvent ${commandName}`, err);
					});
			}
		}

		/*
		 +------------------------------------------------+
		 |                    PRESENCE                    |
		 +------------------------------------------------+
		*/
		async function presence() {
			// Your code here
		}

		/*
		 +------------------------------------------------+
		 |                  READ RECEIPT                  |
		 +------------------------------------------------+
		*/
		async function read_receipt() {
			// Your code here
		}

		/*
		 +------------------------------------------------+
		 |                   		 TYP                    	|
		 +------------------------------------------------+
		*/
		async function typ() {
			// Your code here
		}

		return {
			onAnyEvent,
			onFirstChat,
			onChat,
			onStart,
			onReaction,
			onReply,
			onEvent,
			handlerEvent,
			presence,
			read_receipt,
			typ
		};
	};
};

module.exports._shouldNotifyBan = shouldNotifyBan;
module.exports._banNotiSeen = banNotiSeen;
module.exports._isSpamDuplicate = isSpamDuplicate;
module.exports._spamDedupeSeen = spamDedupeSeen;
module.exports._receiptGate = {
	isRealMessageEvent,
	claimDeliveredReceipt,
	markAsReadCoalesced,
	RECEIPT_READ_WINDOW_MS,
	_reset() {
		receiptDeliveredSeen.clear();
		receiptLastReadAt.clear();
		for (const timer of receiptPendingRead.values())
			clearTimeout(timer);
		receiptPendingRead.clear();
	}
};
