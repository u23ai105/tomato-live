// Run only a copy of the activation script with synthetic files and stubbed host commands.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

for (const failure of ['none', 'start', 'nginx', 'readiness']) {
  test('compatible update, injected failure = ' + failure, t => {
    const dir = mkdtempSync(join(tmpdir(),'tomato-update-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const put = (name,data) => writeFileSync(join(dir,name), data);
    const read = name => readFileSync(join(dir,name),'utf8');
    for (const name of ['update','edge','backups']) mkdirSync(join(dir,name));
    put('backup.sh', 'echo original > backups/tomato-1.dump');
    for (const prefix of ['', 'update/']) {
      const version = prefix ? 'candidate' : 'old';
      put(prefix+'https.conf',version);
      put(prefix+'compose.yaml',version);
      put(prefix+'check.sh','exit 0');
      put(prefix+'start.sh', 'echo '+version+' >> started\n'+(prefix ? '[[ $FAILURE != start ]]' : 'exit 0'));
    }
    const script = readFileSync('deploy/runtime/activate.sh','utf8');
    assert.match(script,/^cd \/opt\/tomato$/m);
    put('activate.sh',`
      systemctl() { echo "$*" >> services; }
      sleep() { :; }
      curl() { [[ "$FAILURE" != readiness ]]; }
      docker() {
        echo "$*" >> commands
        if [[ "$*" == *'nginx -t' && "$FAILURE" == nginx && $(cat https.conf) == candidate ]]; then return 1; fi
        return 0
      }
    `+script.replace(/^cd \/opt\/tomato$/m,''));
    const run = spawnSync('bash',['activate.sh'],{cwd:dir,encoding:'utf8',env:{PATH:'/usr/bin:/bin',FAILURE:failure}});
    const success = failure === 'none';
    assert.equal(run.status,success?0:1,run.stderr);
    assert.equal(read('previous/db.dump'),'original\n');
    assert.equal(read('previous/compose.yaml'),'old');
    assert.equal(read('compose.yaml'),success?'candidate':'old');
    assert.equal(read('edge/https.conf'),success?'candidate':'old');
    assert.equal(read('started'),success?'candidate\n':'candidate\nold\n');
    assert.equal(read('commands').includes('tag tomato-live:previous tomato-live:release'),!success);
    assert.match(read('services'),/start tomato-check.timer\n$/);
  });
}
