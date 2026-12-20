// Run once from the Backend folder:  node patch-for-render.js
// It edits server.js for Render hosting and saves a copy as server.backup.js
const fs = require("fs");

const file = "server.js";
if (!fs.existsSync(file)) {
  console.log("server.js not found. Run this from the Backend folder.");
  process.exit(1);
}
let code = fs.readFileSync(file, "utf8");

const changes = [
  [
    'app.use("/images", express.static("images"));',
    'app.use("/images", express.static(path.join(process.env.DATA_DIR || __dirname, "images")));',
  ],
  [
    'const BASE_URL = "http://10.46.22.1:3000";;',
    'const BASE_URL = process.env.BASE_URL || "http://localhost:3000";\nconst DATA_DIR = process.env.DATA_DIR || __dirname;',
  ],
  [
    'const db = new DatabaseSync("mtl.db");',
    'const db = new DatabaseSync(path.join(DATA_DIR, "mtl.db"));',
  ],
  [
    'const IMAGES_DIR = path.join(__dirname, "images");',
    'const IMAGES_DIR = path.join(DATA_DIR, "images");',
  ],
  [
    "const PORT = 3000;",
    `if (process.env.ADMIN_EMAIL) {
  const r = db.prepare("UPDATE users SET role = 'admin' WHERE email = ?")
    .run(process.env.ADMIN_EMAIL.toLowerCase());
  console.log(r.changes ? "Admin set for " + process.env.ADMIN_EMAIL : "Admin email not registered yet");
}
const PORT = process.env.PORT || 3000;`,
  ],
];

if (code.includes("process.env.DATA_DIR")) {
  console.log("server.js is already patched. Nothing to do.");
  process.exit(0);
}

fs.writeFileSync("server.backup.js", code);
let failed = 0;
for (const [from, to] of changes) {
  if (code.includes(from)) {
    code = code.replace(from, to);
    console.log("OK      " + from.slice(0, 55));
  } else {
    failed++;
    console.log("MISSING " + from.slice(0, 55));
  }
}
if (failed) {
  console.log("\n" + failed + " line(s) not found, so server.js was NOT changed. Send me this output.");
  process.exit(1);
}
fs.writeFileSync(file, code);
console.log("\nDone. Your old file is saved as server.backup.js");