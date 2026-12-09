// Pure helpers of js/bpi-documents.js. Run: node tests/bpi-documents-ui.test.cjs
const fs = require("fs"), vm = require("vm"), assert = require("assert").strict, path = require("path");
const win = { document: { getElementById: () => null } }; win.window = win;
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "js", "bpi-documents.js"), "utf8") + "\nthis.B = BpiDocuments;", vm.createContext(win));
const { hexToBytes, publishedFrom } = win.B;
assert.deepEqual([...hexToBytes("\\x000fff25504446")], [0, 15, 255, 0x25, 0x50, 0x44, 0x46]);
assert.deepEqual([...hexToBytes("")], []);
assert.equal(publishedFrom("20261013-FM-PTYPJJHM0002-PR_WCS01_UCM01038193.pdf"), "2026-10-13");
assert.equal(publishedFrom("report.pdf"), null);
assert.equal(publishedFrom(null), null);
console.log("bpi-documents-ui: 5 checks passed");
