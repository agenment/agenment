import crypto from 'node:crypto';
import { RuntimeAdapterRegistry } from '@agenment/runtime-adapters';
import type { DispatchTaskInput, RuntimeAdapterName } from '@agenment/shared';

async function benchAdapter(registry: RuntimeAdapterRegistry, name: RuntimeAdapterName, iterations: number) {
  const adapter = registry.get(name);
  await adapter.healthCheck(); // warm up local harness
  const latencies: number[] = [];
  let replayHits = 0;

  for (let i = 0; i < iterations; i++) {
    const input: DispatchTaskInput = {
      idempotencyKey: `bench-${name}-${i}-${crypto.randomBytes(4).toString('hex')}`,
      companyId: 'bench-company',
      workOrderId: `wo-${i}`,
      workOrderCode: `WO-BENCH-${i}`,
      employeeId: 'emp-bench',
      employeeCode: 'EMP-013',
      employeeName: '韩川',
      employeeTitle: '后端工程师',
      modelProfile: 'openai/gpt-4.1',
      fallbackModels: ['anthropic/claude-3.7-sonnet'],
      allowedTools: ['code_edit', 'shell_sandbox'],
      deliverableSpec: '基准测试交付物',
      acceptanceCriteria: ['零错误完成四接口调用'],
      handbookContext: ['无证据不进检查'],
      memoryContext: ['上次一次通过'],
      workstationRef: 'pve-lxc-bench',
      computeLeaseId: `lease-${i}`
    };
    const t0 = performance.now();
    const ack = await adapter.dispatchTask(input);
    const ackReplay = await adapter.dispatchTask(input);
    if (ackReplay.idempotentReplay && ackReplay.taskRef === ack.taskRef) replayHits += 1;
    await adapter.getTaskStatus(ack.taskRef);
    await adapter.fetchResult(ack.taskRef);
    await adapter.getUsage(ack.taskRef);
    latencies.push(performance.now() - t0);
  }

  latencies.sort((a, b) => a - b);
  const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  return {
    adapter: name,
    iterations,
    replayHits,
    avgCycleMs: Number(avg.toFixed(2)),
    p50CycleMs: Number(p50.toFixed(2)),
    p95CycleMs: Number(p95.toFixed(2))
  };
}

async function main() {
  const registry = new RuntimeAdapterRegistry();
  try {
    const maus = await benchAdapter(registry, 'openmausbot', 30);
    const openma = await benchAdapter(registry, 'openma', 30);
    console.log(JSON.stringify({ measuredAt: new Date().toISOString(), results: [maus, openma] }, null, 2));
  } finally {
    await registry.closeAll();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
