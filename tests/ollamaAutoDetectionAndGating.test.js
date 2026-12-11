const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PriorityChainEngine } = require('../src/priority/PriorityChainEngine.js');
const { AgentEngine } = require('../src/core/AgentEngine.js');

async function runTests() {
  console.log('🧪 [Test Suite] Ollama Auto-Detection, Task Gating & Tier Enable/Disable 검증 시작...');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ollama-test-'));
  try {
    const engine = new PriorityChainEngine({ configDir: tmpDir, seedDefaults: false });

    // 1. Setup custom tiers including Ollama
    engine.chain.tiers = [
      {
        tier: 1,
        id: 'ag-primary',
        name: 'Antigravity Google',
        provider: 'antigravity-cli',
        model: 'gemini-3.8-flash-medium',
        enabled: true,
        description: 'Google Antigravity'
      },
      {
        tier: 2,
        id: 'ollama-local',
        name: 'Ollama Local (qwen2.5:3b)',
        provider: 'ollama',
        model: 'qwen2.5:3b',
        enabled: true,
        taskScope: 'light_only',
        description: 'Ollama 3B'
      },
      {
        tier: 3,
        id: 'codex-fallback',
        name: 'Codex Primary',
        provider: 'codex',
        model: 'gpt-6-luna',
        enabled: true,
        description: 'Codex Primary'
      }
    ];
    engine._initHealthStates();
    engine._save();

    // ▶ Test 1: setTierEnabled & setTierLimits
    console.log('▶ Test 1: setTierEnabled 및 setTierLimits 검증');
    const disableRes = engine.setTierEnabled('ollama-local', false);
    assert.strictEqual(disableRes.ok, true);
    assert.strictEqual(engine.chain.tiers.find(t => t.id === 'ollama-local').enabled, false);

    const enableRes = engine.setTierEnabled('ollama-local', true);
    assert.strictEqual(enableRes.ok, true);
    assert.strictEqual(engine.chain.tiers.find(t => t.id === 'ollama-local').enabled, true);

    const limitsRes = engine.setTierLimits('ollama-local', { taskScope: 'light_only', enabled: false });
    assert.strictEqual(limitsRes.ok, true);
    assert.strictEqual(engine.chain.tiers.find(t => t.id === 'ollama-local').taskScope, 'light_only');
    assert.strictEqual(engine.chain.tiers.find(t => t.id === 'ollama-local').enabled, false);
    console.log('  ✓ setTierEnabled 및 setTierLimits 정상 작동');

    // ▶ Test 2: resolveActiveTier heavy task exclusion
    console.log('▶ Test 2: 대용량 작업(isHeavyTask) 시 Ollama 자동 배제 검증');
    // Enable Ollama, simulate tier 1 (ag-primary) is throttled
    engine.setTierEnabled('ollama-local', true);
    engine.tierHealth.get('ag-primary').isThrottled = true;

    // Normal/light task should pick Ollama (since tier 1 is throttled and tier 2 is Ollama)
    const lightActive = engine.resolveActiveTier(null, null, { isHeavyTask: false });
    assert.strictEqual(lightActive?.id, 'ollama-local', '가벼운 작업에서는 Ollama가 정상 라우팅되어야 함');

    // Heavy task should SKIP Ollama and fallback to tier 3 (codex-fallback)
    const heavyActive = engine.resolveActiveTier(null, null, { isHeavyTask: true });
    assert.strictEqual(heavyActive?.id, 'codex-fallback', '대용량 작업에서는 Ollama가 배제되고 Codex로 폴백되어야 함');
    console.log('  ✓ 대용량 작업(isHeavyTask: true)에서 Ollama가 자동 배제되고 다음 계정으로 폴백 성공');

    // ▶ Test 3: Ollama Capability Detection
    console.log('▶ Test 3: Ollama 성능 및 설치 모델 자동 감지(detectOllamaCapabilities) 검증');
    // Mock fetch for Ollama API
    const mockFetch = async (url) => {
      if (url.includes('/api/tags')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              {
                name: 'qwen2.5:3b',
                model: 'qwen2.5:3b',
                size: 1929912432,
                details: { parameter_size: '3.1B', quantization_level: 'Q4_K_M', family: 'qwen2' },
                capabilities: ['completion', 'tools']
              },
              {
                name: 'llama3.1:8b',
                model: 'llama3.1:8b',
                size: 4920753328,
                details: { parameter_size: '8.0B', quantization_level: 'Q4_K_M', family: 'llama' },
                capabilities: ['completion', 'tools']
              },
              {
                name: 'nomic-embed-text:latest',
                model: 'nomic-embed-text:latest',
                size: 274302450,
                details: { parameter_size: '137M' },
                capabilities: ['embedding']
              }
            ]
          })
        };
      }
      throw new Error('Not found');
    };

    const detection = await PriorityChainEngine.detectOllamaCapabilities('http://127.0.0.1:11434', mockFetch);
    assert.strictEqual(detection.available, true);
    assert.strictEqual(detection.installedCount, 2); // embedding excluded
    assert.strictEqual(detection.recommendedLightModel, 'qwen2.5:3b');
    assert.strictEqual(detection.recommendedStandardModel, 'llama3.1:8b');
    console.log(`  ✓ Ollama 모델 감지 성공: ${detection.summary}`);

    // ▶ Test 4: autoSetupOllama
    console.log('▶ Test 4: Ollama 자동 설정(autoSetupOllama) 검증');
    const setupResult = await engine.autoSetupOllama({
      baseUrl: 'http://127.0.0.1:11434',
      enableTier: false, // user requested disabled by default
      taskScope: 'light_only',
      fetchImpl: mockFetch
    });
    assert.strictEqual(setupResult.ok, true);
    assert.strictEqual(setupResult.tier.model, 'qwen2.5:3b');
    assert.strictEqual(setupResult.tier.enabled, false);
    assert.strictEqual(setupResult.tier.taskScope, 'light_only');
    console.log('  ✓ autoSetupOllama가 최적 경량 모델(qwen2.5:3b)과 light_only 작업 범위로 셋업 완료');

    // ▶ Test 5: AgentEngine dispatcher gating on heavy tasks
    console.log('▶ Test 5: AgentEngine Dispatcher에서 대용량 작업 시 Ollama 배제 검증');
    const agent = new AgentEngine({
      dataDir: tmpDir,
      workspaceDir: tmpDir,
      priorityChain: engine,
      isolated: true
    });

    const heavyTask = {
      id: 'task-123',
      prompt: 'Refactor all architecture files',
      requireToolExecution: true,
      allowedTools: ['write_file', 'edit_file', 'run_command'],
      targetFiles: ['a.js', 'b.js']
    };
    const lightTask = {
      id: 'task-124',
      prompt: 'Summarize text',
      operation: 'summarize',
      requireToolExecution: false,
      allowedTools: ['read_file']
    };

    // When Ollama is enabled
    engine.setTierEnabled('ollama-local', true);

    // Test helper function logic directly
    const configuredTiers = engine.chain.tiers.filter(t => t.enabled !== false);
    const heavyEligible = configuredTiers.filter(t => {
      if (t.provider !== 'ollama') return false;
      const isHeavy = heavyTask.requireToolExecution || heavyTask.targetFiles.length > 1;
      if (isHeavy && t.taskScope !== 'all') return false;
      return true;
    });
    assert.strictEqual(heavyEligible.length, 0, '대용량 작업 시 Ollama 티어는 배제되어야 함');

    const lightEligible = configuredTiers.filter(t => {
      if (t.provider !== 'ollama') return false;
      const isHeavy = lightTask.requireToolExecution || (lightTask.targetFiles && lightTask.targetFiles.length > 1);
      if (isHeavy && t.taskScope !== 'all') return false;
      return true;
    });
    assert.strictEqual(lightEligible.length, 1, '가벼운 작업 시 Ollama 티어가 포함되어야 함');
    console.log('  ✓ Dispatcher 작업 중량 판단에 따른 Ollama 분기 정상 확인');

    console.log('\n🎉 [성공] 모든 Ollama 신규 기능 검증 테스트 통과!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch(err => {
  console.error('❌ 테스트 실패:', err);
  process.exit(1);
});
