// Which sentences count as calling Umbra. Run with: node tests/test_wake.js
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm");
const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "call.js"), "utf8"), context);

const wakes = {
    "Hey Umbra, what's the weather tomorrow?": "what's the weather tomorrow?",
    "Hey, umbra.": "", "Okay, umbrella. Stop.": "Stop.", "Okay, Umbra, stop.": "stop.", "And hey Umbra.": "",
    "But hey, Umbra, hello": "hello", "Bookie umbra, stop.": "stop.", "Volke umbra": "", "Hayumbra.": "",
    "Payumbra, what's new?": "what's new?", "Tumbra": "", "Cumbra.": "", "Umbra, are you there?": "are you there?"
};
for (const [said, rest] of Object.entries(wakes)) assert.strictEqual(context.afterWakePhrase(said), rest, said);

for (const said of ["The game is on tonight.", "Take an umbrella.", "Hey, how are you?", "The penumbra is wide.", "Penumbra",
    "I told him about Umbra yesterday.", "Okay, number two.", ""]) {
    assert.strictEqual(context.afterWakePhrase(said), null, said);
}
assert.strictEqual(context.afterWakePhrase("Goodbye Umbra."), null);
assert.strictEqual(context.afterWakePhrase("Stop, Umbra.", true), null);
assert.strictEqual(context.afterWakePhrase("Hey Umbra, stop.", true), "stop.");
console.log("ok");
