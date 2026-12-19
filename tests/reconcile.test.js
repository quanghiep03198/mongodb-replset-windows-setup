const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const test = require("node:test");

const source = fs.readFileSync("ReplSet.ps1", "utf8");
const match = source.match(/\$reconcileScript = @'\r?\n([\s\S]*?)\r?\n'@/);
const target = {
  setName: "rs0",
  primary: "127.0.0.1:27017",
  secondary: "127.0.0.1:27018",
  arbiter: "127.0.0.1:27019",
  timeoutMS: 1000
};

function run(initial, options = {}) {
  assert.ok(match, "Replica set reconciliation script is missing");
  let config = initial && structuredClone(initial);
  const changes = [];
  const admin = {
    adminCommand(command) {
      if (command.hello) {
        return options.hello || { ok: 1, setName: config ? config._id : undefined, isWritablePrimary: true };
      }
      if (command.replSetGetConfig) {
        if (options.configError) return options.configError;
        if (!config) {
          throw Object.assign(new Error("no replset config has been received"), { code: 94, codeName: "NotYetInitialized" });
        }
        return { ok: 1, config: structuredClone(config), commitmentStatus: true };
      }
      if (command.replSetInitiate) {
        config = structuredClone(command.replSetInitiate);
        changes.push(structuredClone(config));
        return { ok: 1 };
      }
      if (command.replSetReconfig) {
        assert.equal(command.force, undefined, "reconfiguration must not be forced");
        if (options.failReconfig) return { ok: 0, errmsg: "reconfiguration rejected" };
        const next = structuredClone(command.replSetReconfig);
        const voters = c => new Set(c.members.filter(m => m.votes !== 0).map(m => m.host));
        const oldVoters = voters(config);
        const newVoters = voters(next);
        const changesInVotes = [...oldVoters].filter(h => !newVoters.has(h)).length +
          [...newVoters].filter(h => !oldVoters.has(h)).length;
        assert.ok(changesInVotes <= 1, "more than one voting member changed at once");
        config = next;
        changes.push(structuredClone(config));
        return { ok: 1 };
      }
      throw new Error(`Unexpected command: ${JSON.stringify(command)}`);
    }
  };
  const output = [];
  const code = match[1].replace("__TARGET_CONFIG__", JSON.stringify(target));
  vm.runInNewContext(code, {
    db: admin,
    print: value => output.push(value),
    EJSON: JSON,
    sleep: () => {},
    Date,
    Mongo: function () { this.getDB = () => admin; }
  });
  return { config, changes, result: JSON.parse(output.at(-1)) };
}

const member = (id, host, extra = {}) => ({ _id: id, host: `127.0.0.1:${host}`, ...extra });
const initialConfig = members => ({ _id: "rs0", version: 1, members });

test("initializes a new set with two data members and an arbiter", () => {
  const { config, result } = run(null);
  assert.equal(result.ok, 1);
  assert.deepEqual(config.members.map(m => [m.host, !!m.arbiterOnly]), [
    [target.primary, false], [target.secondary, false], [target.arbiter, true]
  ]);
});

test("reconciles an existing set one voting member at a time", () => {
  const { config, changes, result } = run(initialConfig([
    member(0, 27017), member(1, 27018), member(2, 27019), member(3, 27020)
  ]));
  assert.equal(result.ok, 1);
  assert.deepEqual(config.members.map(m => [m.host, !!m.arbiterOnly]).sort(), [
    [target.primary, false], [target.secondary, false], [target.arbiter, true]
  ].sort());
  assert.ok(changes.length >= 2);
});

test("leaves an already matching set untouched", () => {
  const { changes, result } = run(initialConfig([
    member(0, 27017, { priority: 2 }),
    member(1, 27018, { priority: 1 }),
    member(2, 27019, { arbiterOnly: true })
  ]));
  assert.equal(result.ok, 1);
  assert.equal(changes.length, 0);
});

test("surfaces reconfiguration failures instead of claiming success", () => {
  const { result } = run(initialConfig([
    member(0, 27017), member(1, 27018), member(2, 27020)
  ]), { failReconfig: true });
  assert.equal(result.ok, 0);
  assert.match(result.errmsg, /reconfiguration rejected/);
});

test("refuses to modify another replica set", () => {
  const { changes, result } = run({ _id: "other", version: 1, members: [member(0, 27017)] });
  assert.equal(result.ok, 0);
  assert.match(result.errmsg, /different replica set/);
  assert.equal(changes.length, 0);
});

test("does not mistake configuration errors for an uninitialized set", () => {
  const { changes, result } = run(null, { configError: { ok: 0, code: 13, errmsg: "unauthorized" } });
  assert.equal(result.ok, 0);
  assert.match(result.errmsg, /unauthorized/);
  assert.equal(changes.length, 0);
});

test("stops rather than removing the current primary", () => {
  const { changes, result } = run(initialConfig([
    member(0, 27017), member(1, 27018), member(2, 27020)
  ]), { hello: { ok: 1, isWritablePrimary: true, me: "127.0.0.1:27020" } });
  assert.equal(result.ok, 0);
  assert.match(result.errmsg, /current primary/);
  assert.equal(changes.length, 0);
});
