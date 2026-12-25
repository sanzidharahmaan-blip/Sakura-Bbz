"use strict";

const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");

module.exports = {
  config: {
    name: "owner",
    version: "2.0.0",
    author: "Sumon",
    role: 0,
    shortDescription: "Owner information with image",
    longDescription: "Show owner information with profile picture",
    category: "Information",
    guide: "{pn}owner"
  },

  onStart: async function ({ api, event }) {
    const ownerText = `╭─ 👑 Oᴡɴᴇʀ Iɴғᴏ 👑 ─╮
│ 👤 Nᴀᴍᴇ : Sᴀɴᴢɪᴅʜᴀ Rᴀʜᴍᴀᴀɴ 亗
│ 🧸 Nɪᴄᴋ : Sᴀɴᴢᴜ
│ 🎂 Aɢᴇ : 18+
│ 💘 Rᴇʟᴀᴛɪᴏɴ : Sɪɴɢʟᴇ
│ 🎓 Pʀᴏғᴇssɪᴏɴ : Sᴛᴜᴅʏ
│ 📚 Eᴅᴜᴄᴀᴛɪᴏɴ : HSC 2ᴋ26
│ 🏡 Lᴏᴄᴀᴛɪᴏɴ : Dʜᴀᴋᴀ
├─ 🔗 Cᴏɴᴛᴀᴄᴛ ─╮
│ 📘 Fᴀᴄᴇʙᴏᴏᴋ : http://fb.com/Saanzidha.00
│ 💬 Mᴇssᴇɴɢᴇʀ : http://m.me/Saanzidha.00
╰────────────────╯

       💗 Tʜᴀɴᴋs Fᴏʀ Vɪsɪᴛɪɴɢ 💗`;

    const cacheDir = path.join(__dirname, "cache");
    const imgPath = path.join(cacheDir, "sanzu-owner.jpg");

    try {
      await fs.ensureDir(cacheDir);

      const imgLink = "https://files.catbox.moe/4b29lc.jpg";

      const response = await axios.get(imgLink, {
        responseType: "arraybuffer",
        timeout: 20000
      });

      await fs.writeFile(imgPath, Buffer.from(response.data));

      api.sendMessage(
        {
          body: ownerText,
          attachment: fs.createReadStream(imgPath)
        },
        event.threadID,
        async (err) => {
          await fs.remove(imgPath).catch(() => {});
          if (err) console.log("OWNER SEND ERROR:", err);
        },
        event.messageID
      );

    } catch (error) {
      console.log("OWNER IMAGE ERROR:", error.message);

      api.sendMessage(
        ownerText,
        event.threadID,
        event.messageID
      );
    }
  }
};
