/**
 * @project My-Codex
 * @provenance:rogan-core
 * @description Test Suite verifying Metamorphic Hub (핫리로드 _ 신체 변형 시스템) & Collision Shield.
 */
'use strict';

const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { MetamorphicHub } = require('../src/morph/Hub.js');
let testProfile;

async function testMetamorphicHub() {
  console.log('🧪 [Test Suite] 핫리로드 _ 신체 변형 시스템 종합 검증 시작...\n');

  const tmpDir = testProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-morph-test-'));
  const hub = new MetamorphicHub({ workspaceDir: tmpDir, dataDir: tmpDir, desktopUiDir: tmpDir, watchEnabled: false });

  // 1. Organ Slots Verification
  console.log('▶ Test 1: 독립 장기 슬롯(UI, Theme, Font, Features) 격리 구조 검증');
  const status = hub.getHubStatus();
  assert.ok(status.slots.theme);
  assert.ok(status.slots.font);
  assert.ok(status.slots.ui);
  assert.ok(status.slots.features);
  assert.strictEqual(status.slots.theme.organ, 'theme');

  // The renderer must consume the Hub's slot contract, not fields it never provides.
  const appSource = fs.readFileSync(path.join(__dirname, '../src/ui/desktop/app.js'), 'utf8');
  const rendererSource = appSource.match(/function renderMorphSlots\(slots\) \{[\s\S]*?\n\}/);
  assert.ok(rendererSource, 'Metamorphic Hub renderer exists');
  const list = { children: [], appendChild(card) { this.children.push(card); }, replaceChildren() { this.children = []; } };
  const document = { createElement(tagName) { return {
    tagName, className: '', style: {}, children: [], textContent: '',
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); }
  }; } };
  const renderMorphSlots = new Function('document', 'morphSlotsList', `${rendererSource[0]}; return renderMorphSlots;`)(document, list);
  renderMorphSlots(status.slots);
  assert.strictEqual(list.children.length, 4, 'all four Hub slots render');
  const textOf = node => `${node.textContent || ''}${(node.children || []).map(textOf).join('')}`;
  assert.ok(list.children.every(card => !textOf(card).includes('undefined')), 'slot cards do not render missing contract fields');
  assert.ok(textOf(list.children[0]).includes('(theme)'), 'the organ kind comes from the Hub contract');
  assert.ok(textOf(list.children[0]).includes('마지막 변경:'), 'the available timestamp is shown instead of a missing author');
  assert.doesNotMatch(rendererSource[0], /innerHTML\s*=/, 'slot values render through text nodes instead of HTML parsing');
  renderMorphSlots({ hostile: { name: '<img src=x onerror=alert(1)>', organ: '<svg>', version: '<script>', lastModified: 'invalid' } });
  assert.equal(list.children[0].children[0].children[0].textContent, '<img src=x onerror=alert(1)> (<svg>)');
  assert.equal(list.children[0].children[0].children[1].textContent, 'v<script>');
  const reloadSafetySource = appSource.match(/function canReloadRendererNow\(\{[\s\S]*?\n\}/);
  assert.ok(reloadSafetySource, 'renderer reload safety gate exists');
  const canReloadRendererNow = new Function(`${reloadSafetySource[0]}; return canReloadRendererNow;`)();
  assert.strictEqual(canReloadRendererNow({}), true, 'an idle empty screen can reload updated renderer code');
  for (const state of [
    { inFlight: true }, { hasDraft: true }, { hasAttachments: true }, { hasConversation: true }
  ]) {
    assert.strictEqual(canReloadRendererNow(state), false, 'renderer reload is deferred while user work is present');
  }
  assert.match(appSource, /window\.location\.reload\(\)/, 'safe UI source changes reload the renderer');
  assert.match(appSource, /if \(organ === 'ui'.*requestSafeUiMorphReload\(\)/s, 'UI source events use the guarded reload path');
  const appearanceSource = appSource.match(/function applyMorphAppearance\(organs\) \{[\s\S]*?\n\}/);
  const refreshSource = appSource.match(/async function refreshMorphStatus\(\) \{[\s\S]*?\n\}/);
  assert.ok(appearanceSource && refreshSource);
  const properties = new Map();
  const appearanceDir = path.join(tmpDir, 'appearance');
  fs.mkdirSync(appearanceDir);
  const appearanceHub = new MetamorphicHub({ dataDir: appearanceDir, watchEnabled: false });
  const appearanceDocument = { documentElement: { style: {
    setProperty: (key, value) => properties.set(key, value),
    removeProperty: key => properties.delete(key)
  } } };
  const refreshAppearance = new Function('document', 'readWorkbenchSnapshot', 'renderMorphSlots', 'renderWorkbenchModules',
    `${appearanceSource[0]}; ${refreshSource[0]}; return refreshMorphStatus;`)(appearanceDocument, async () => appearanceHub.getHubStatus(), () => {}, () => {});
  appearanceHub.mutateOrgan('theme', 'accentOrange', '#6d28d9', 'test');
  appearanceHub.mutateOrgan('font', 'fontSans', 'Menlo, monospace', 'test');
  await refreshAppearance();
  assert.strictEqual(properties.get('--accent-orange'), '#6d28d9');
  assert.strictEqual(properties.get('--font-sans'), 'Menlo, monospace');
  appearanceHub.mutateOrgan('theme', 'accentOrange', '', 'test');
  await refreshAppearance();
  assert.strictEqual(properties.has('--accent-orange'), false, 'an empty override restores the stylesheet default');
  console.log('  ✓ UI, 디자인, 폰트, 기능이 독립된 조립형 슬롯으로 격리 확인 완료');

  // 2. Surgical In-Place Mutation Test (No restart)
  console.log('▶ Test 2: 무중단 외과적 부분 변형(Surgical Mutation) 및 버전 갱신 검증');
  let eventFired = false;
  hub.once('morph_applied', (event) => {
    eventFired = true;
    assert.strictEqual(event.organ, 'theme');
    assert.strictEqual(event.payload.newValue, '#a855f7');
  });

  const mutationResult = hub.mutateOrgan('theme', 'accentCyan', '#a855f7', 'ai-agent');
  assert.strictEqual(mutationResult.ok, true);
  assert.strictEqual(mutationResult.value, '#a855f7');
  assert.strictEqual(eventFired, true);

  const updatedTheme = hub.getOrganData('theme');
  assert.strictEqual(updatedTheme.accentCyan, '#a855f7');
  console.log('  ✓ 앱 재시작 없이 디자인 슬롯만 실시간 핫스왑 성공 (v1 -> v2)');

  // 3. Collision Shield Test (Prevent uncommitted branch drift)
  console.log('▶ Test 3: 단일 진실 원천(Single Source) 잠금 및 버전 일치성 검증');
  assert.strictEqual(hub.slots.theme.version, 2);
  const lock1 = hub.acquireOrganLock('theme', 'worker-a', 200);
  assert.strictEqual(lock1.acquired, true);
  assert.strictEqual(hub.acquireOrganLock('theme', 'worker-b', 200).acquired, false);
  assert.throws(() => hub.mutateOrgan('theme', 'accentCyan', '#000000', 'worker-b', { lockOwner: 'worker-b' }), /currently locked/);
  hub.releaseOrganLock('theme', 'worker-a');
  assert.strictEqual(hub.acquireOrganLock('theme', 'worker-b', 200).acquired, true);
  hub.releaseOrganLock('theme', 'worker-b');
  console.log('  ✓ 모듈별 원자적 변경이 단일 레저에 기록되어 다중 버전 분기 방지 확인');

  // 4. Temp-file ignore + Deferred Busy Queue Test
  console.log('▶ Test 4: 임시 파일(.tmp) 감시 무시 및 활성 턴 지연 큐(deferIfBusy) 검증');
  assert.strictEqual(hub._isIgnoredWatchPath('theme/theme.json.1234.abcd.tmp'), true);
  assert.strictEqual(hub._isIgnoredWatchPath('.git/index.lock'), true);
  assert.strictEqual(hub._isIgnoredWatchPath('theme/theme.json'), false);

  let busy = true;
  const busyHub = new MetamorphicHub({
    workspaceDir: tmpDir,
    dataDir: tmpDir,
    desktopUiDir: tmpDir,
    watchEnabled: false,
    canMutate: () => !busy
  });
  assert.throws(() => busyHub.mutateOrgan('font', 'baseSize', '15px', 'agent'), /blocked while a request/);
  const queued = busyHub.mutateOrgan('font', 'baseSize', '15px', 'agent', { deferIfBusy: true });
  assert.strictEqual(queued.ok, true);
  assert.strictEqual(queued.queued, true);
  assert.strictEqual(busyHub.getHubStatus().pendingMutationsCount, 1);
  busy = false;
  const flushed = busyHub.flushPendingMutations();
  assert.strictEqual(flushed.flushed, 1);
  assert.strictEqual(busyHub.getOrganData('font').baseSize, '15px');

  // Auto-drain timer verification when busy clears asynchronously without manual flush call
  let asyncBusy = true;
  const autoHub = new MetamorphicHub({
    workspaceDir: tmpDir,
    dataDir: tmpDir,
    desktopUiDir: tmpDir,
    watchEnabled: false,
    pendingFlushIntervalMs: 15,
    canMutate: () => !asyncBusy
  });
  const autoQueued = autoHub.mutateOrgan('font', 'baseSize', '16px', 'agent', { deferIfBusy: true });
  assert.strictEqual(autoQueued.queued, true);
  asyncBusy = false;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.strictEqual(autoHub.getHubStatus().pendingMutationsCount, 0);
  assert.strictEqual(autoHub.getOrganData('font').baseSize, '16px');
  autoHub.stopWatchers();

  const queueDir = path.join(tmpDir, 'durable-queue');
  fs.mkdirSync(queueDir);
  let queueBusy = true;
  const queueOptions = { dataDir: queueDir, watchEnabled: false, canMutate: () => !queueBusy };
  const beforeRestart = new MetamorphicHub(queueOptions);
  beforeRestart.mutateOrgan('theme', 'accentOrange', '#6d28d9', 'test', { deferIfBusy: true });
  beforeRestart.mutateOrgan('font', 'baseSize', '17px', 'test', { deferIfBusy: true });
  beforeRestart.stopWatchers();
  const afterRestart = new MetamorphicHub(queueOptions);
  assert.equal(afterRestart.getHubStatus().pendingMutationsCount, 2);
  afterRestart.once('morph_applied', () => { queueBusy = true; });
  queueBusy = false;
  assert.equal(afterRestart.flushPendingMutations().remaining, 1);
  assert.equal(afterRestart.getOrganData('theme').accentOrange, '#6d28d9');
  assert.notEqual(afterRestart.getOrganData('font').baseSize, '17px');
  afterRestart.stopWatchers();
  const afterInterruptedFlush = new MetamorphicHub(queueOptions);
  queueBusy = false;
  assert.equal(afterInterruptedFlush.flushPendingMutations().flushed, 1);
  assert.equal(afterInterruptedFlush.getOrganData('font').baseSize, '17px');
  queueBusy = true;
  const themeFile = path.join(afterInterruptedFlush.organsDir, 'theme', 'theme.json');
  const expectedHash = afterInterruptedFlush._hash(fs.readFileSync(themeFile));
  afterInterruptedFlush.mutateOrgan('theme', 'accentOrange', '#15803d', 'test', { deferIfBusy: true, expectedHash });
  const savePending = afterInterruptedFlush._savePendingMutations;
  afterInterruptedFlush._savePendingMutations = () => { throw new Error('test interruption after applying'); };
  queueBusy = false;
  assert.equal(afterInterruptedFlush.flushPendingMutations().remaining, 1);
  const applied = fs.readFileSync(themeFile, 'utf8');
  afterInterruptedFlush._savePendingMutations = savePending;
  afterInterruptedFlush.stopWatchers();
  const recovered = new MetamorphicHub(queueOptions);
  const replay = recovered.flushPendingMutations();
  assert.equal(replay.flushed, 1);
  assert.deepEqual(replay.errors, []);
  assert.equal(replay.remaining, 0);
  assert.equal(fs.readFileSync(themeFile, 'utf8'), applied, 'replay recognizes the committed mutation without another write');
  recovered.stopWatchers();

  queueBusy = true;
  recovered.mutateOrgan('font', 'baseSize', '18px', 'test', { deferIfBusy: true });
  recovered.stopWatchers();
  const watched = new MetamorphicHub({ ...queueOptions, desktopUiDir: queueDir, watchEnabled: true, pendingFlushIntervalMs: 15 });
  try {
    queueBusy = false;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('restored mutation did not apply')), 1000);
      watched.once('morph_applied', () => { clearTimeout(timer); resolve(); });
    });
    assert.equal(watched.getOrganData('font').baseSize, '18px');
    assert.equal(watched.getHubStatus().pendingMutationsCount, 0);
  } finally {
    watched.stopWatchers();
  }

  // Live DesktopServer HTTP /api/morph/mutate queue + turn-end flush verification
  const { DesktopServer } = require('../src/ui/desktop/server.js');
  if (typeof DesktopServer.prototype._decrementActiveTurns === 'function') {
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'only-chat-morph-http-'));
    const serverWorkspace = path.join(serverDir, 'workspace');
    fs.mkdirSync(serverWorkspace, { recursive: true });
    const app = new DesktopServer({ port: 0, isolated: true, dataDir: serverDir, workspaceDir: serverWorkspace, enableQuotaRefresh: false });
    const releases = new Map();
    try {
      const uiDir = fs.mkdirSync(path.join(serverDir, 'ui'), { recursive: true });
      const uiFile = path.join(uiDir, 'app.js');
      fs.writeFileSync(uiFile, '');
      app.hub.desktopUiDir = uiDir;
      app.hub.watchEnabled = true;
      app.hub.startLiveWatchers();
      assert.ok(app.hub.watchers.length > 0);

      const dispatcher = app.engine.dispatcher;
      dispatcher.getMemoryMetrics = () => ({ allowedWorkers: 2 });
      dispatcher.executeTask = task => new Promise(resolve => releases.set(task.id, resolve));
      const notifyOnCompletion = id => new Promise(resolve => {
        const onCompleted = ({ task }) => {
          if (task.id !== id) return;
          dispatcher.off('worker_completed', onCompleted);
          resolve();
        };
        dispatcher.on('worker_completed', onCompleted);
      });

      const started = await app.start();
      const signal = AbortSignal.timeout(8000);
      const streamRes = await fetch(`${started.url}/api/morph/stream`, { signal });
      assert.strictEqual(streamRes.status, 200);
      const streamReader = streamRes.body.getReader();
      const streamDecoder = new TextDecoder();
      let streamBuffer = '';
      const nextMorphEvent = async () => {
        while (!streamBuffer.includes('\n\n')) {
          const chunk = await streamReader.read();
          assert.strictEqual(chunk.done, false, 'morph event stream stays open while subscribed');
          streamBuffer += streamDecoder.decode(chunk.value, { stream: true });
        }
        const boundary = streamBuffer.indexOf('\n\n');
        const frame = streamBuffer.slice(0, boundary);
        streamBuffer = streamBuffer.slice(boundary + 2);
        const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
        assert.ok(dataLine, 'morph stream event contains a data frame');
        return JSON.parse(dataLine.slice(6));
      };
      assert.strictEqual((await nextMorphEvent()).type, 'morph_connected');

      const first = 'body-mod-worker-1';
      const second = 'body-mod-worker-2';
      dispatcher.enqueueTasks([
        { id: first, files: ['a.txt'], allowedTools: ['write_file'], requireToolExecution: false },
        { id: second, files: ['b.txt'], allowedTools: ['write_file'], requireToolExecution: false }
      ], { registryTaskKey: 'body-mod-worker-test', managerOwnerChatId: 'body-mod-test' });
      await dispatcher.tick();
      await new Promise(resolve => setImmediate(resolve));
      assert.strictEqual(app.activeTurns, 2);

      const oldAccent = app.hub.getOrganData('theme').accentCyan;
      const mutateRes = await fetch(`${started.url}/api/morph/mutate`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', Origin: started.url },
        body: JSON.stringify({ organ: 'theme', key: 'accentCyan', value: '#22c55e', author: 'ui-live-test' })
      });
      assert.strictEqual(mutateRes.status, 202);
      const mutateBody = await mutateRes.json();
      assert.strictEqual(mutateBody.queued, true);
      assert.strictEqual(app.hub.getHubStatus().pendingMutationsCount, 1);

      const uiVersion = app.hub.slots.ui.version;
      fs.writeFileSync(uiFile, 'void 1;');
      const watchDeadline = Date.now() + 2000;
      while (![...app.hub._pendingWatchEvents.values()].some(item => item.filename === 'app.js')) {
        assert.ok(Date.now() < watchDeadline, 'the watcher must queue the UI change during execution');
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      const firstDone = notifyOnCompletion(first);
      releases.get(first)({ status: 'completed', result: 'first done' });
      await firstDone;
      assert.strictEqual(app.activeTurns, 1);
      assert.strictEqual(app.hub.getOrganData('theme').accentCyan, oldAccent);
      assert.strictEqual(app.hub.slots.ui.version, uiVersion);

      const secondDone = notifyOnCompletion(second);
      releases.get(second)({ status: 'completed', result: 'second done' });
      await secondDone;
      assert.strictEqual(app.activeTurns, 0);
      assert.strictEqual(app.hub.getHubStatus().pendingMutationsCount, 0);
      assert.strictEqual(app.hub.getOrganData('theme').accentCyan, '#22c55e');

      let morphEvent = await nextMorphEvent();
      while (morphEvent.payload?.key !== 'accentCyan') morphEvent = await nextMorphEvent();
      assert.strictEqual(morphEvent.organ, 'theme');
      assert.strictEqual(morphEvent.payload.newValue, '#22c55e');
      let uiEvent = await nextMorphEvent();
      while (uiEvent.payload?.file !== 'app.js') uiEvent = await nextMorphEvent();
      assert.strictEqual(uiEvent.organ, 'ui');
      assert.strictEqual(uiEvent.slot.version, uiVersion + 1);
      await streamReader.cancel();
    } finally {
      for (const release of releases.values()) release({ status: 'failed', reason: 'test cleanup' });
      app.stop();
      fs.rmSync(serverDir, { recursive: true, force: true });
    }
  }
  console.log('  ✓ 활성 턴 중 변형 요청 유실 방지, 자동 드레인 타이머, HTTP 202 큐잉 및 턴 종료 즉시 반영 확인');

  console.log('\n🎉 [성공] 핫리로드 _ 신체 변형 시스템 검증 100% 완료!');
  return true;
}

testMetamorphicHub().catch(err => {
  console.error('\n❌ 테스트 실패:', err);
  process.exitCode = 1;
}).finally(() => {
  if (testProfile) fs.rmSync(testProfile, { recursive: true, force: true });
});
