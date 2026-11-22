const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("mtl.db");

try {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'");
  console.log("role column added");
} catch {
  console.log("role column already exists");
}

const email = "tejoviraju@gmail.com";
const r = db.prepare("UPDATE users SET role = 'admin' WHERE email = ?").run(email);
console.log(r.changes ? "Admin set for " + email : "No user with email " + email + " yet");

console.log(db.prepare("SELECT id, email, role FROM users").all());