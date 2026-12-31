// Put this file next to server.js
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");

module.exports = function (app, db, requireAuth, requireAdminUser) {
  const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || "http://localhost:3000";
  let ready = false;
  try {
    initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    ready = true;
  } catch (e) {
    console.error("Notifications are off:", e.message);
  }

  db.exec(`CREATE TABLE IF NOT EXISTS fcm_tokens (
    token TEXT PRIMARY KEY,
    userId INTEGER NOT NULL
  )`);

  // Customer app: save this phone's token
  app.post("/devices", requireAuth, (req, res) => {
    const token = String((req.body || {}).token || "");
    if (!token) return res.status(400).json({ error: "token is required" });
    db.prepare("INSERT OR REPLACE INTO fcm_tokens (token, userId) VALUES (?, ?)")
      .run(token, req.user.id);
    res.json({ ok: true });
  });

  // Customer app: remove the token on logout
  app.delete("/devices", requireAuth, (req, res) => {
    db.prepare("DELETE FROM fcm_tokens WHERE token = ? AND userId = ?")
      .run(String((req.body || {}).token || ""), req.user.id);
    res.json({ ok: true });
  });

  // Admin app: message to all customers
  app.post("/admin/notifications", requireAdminUser, async (req, res) => {
    const title = String((req.body || {}).title || "").trim();
    const body = String((req.body || {}).body || "").trim();
        if (!title || !body) return res.status(400).json({ error: "Enter a title and message" });
    const image = String((req.body || {}).image || "").trim();
    const link = String((req.body || {}).link || "").trim();
    if (/[\\/]/.test(image)) return res.status(400).json({ error: "Invalid image name" });
    if (link && !/^https?:\/\/\S+$/i.test(link)) {
      return res.status(400).json({ error: "Link must start with http:// or https://" });
    }
    if (!ready) return res.status(503).json({ error: "Firebase is not set up on the server" });
    try {
            const message = { topic: "all", notification: { title, body }, data: { link } };
      if (image) {
        const imageUrl = `${BASE_URL}/images/${image}`;
        message.notification.imageUrl = imageUrl;
        message.apns = {
          payload: { aps: { mutableContent: true } },
          fcmOptions: { imageUrl },
        };
      }
      await getMessaging().send(message);
      res.json({ ok: true });
    } catch (e) {
      console.error("Broadcast failed:", e.message);
      res.status(500).json({ error: "Could not send the notification" });
    }
  });

  // Message to the one customer who owns an order
  return async function notifyOrder(orderId, message) {
    if (!ready) return;
    try {
      const tokens = db
        .prepare(
          `SELECT t.token FROM fcm_tokens t
           JOIN orders o ON o.userId = t.userId WHERE o.id = ?`
        )
        .all(orderId)
        .map((r) => r.token);
      if (tokens.length === 0) return;

      const result = await getMessaging().sendEachForMulticast({
        tokens,
        notification: { title: `Order #${orderId}`, body: message },
      });

      // Forget tokens of uninstalled apps
      result.responses.forEach((r, i) => {
        if (r.error && r.error.code === "messaging/registration-token-not-registered") {
          db.prepare("DELETE FROM fcm_tokens WHERE token = ?").run(tokens[i]);
        }
      });
    } catch (e) {
      console.error("Order notification failed:", e.message);
    }
  };
};