import { Logger } from '@nestjs/common';
import { createApp } from './bootstrap';
import { CONFIG, type AppConfig } from './config';
import { WorkerService } from './worker/worker.service';

async function main() {
  const app = await createApp();
  const config = app.get<AppConfig>(CONFIG);
  await app.listen(config.API_PORT, '0.0.0.0');
  Logger.log(`Pay with ARAF API listening on :${config.API_PORT} (${config.APP_ENV}, ${config.PLATFORM_ENVIRONMENT})`, 'Bootstrap');
  // Run the background worker inside the API process:
  //  - local convenience, when explicitly requested; or
  //  - the sandbox demo (SANDBOX_DEMO_FINANCING, already restricted to SANDBOX records, simulators and no live
  //    operations), so a demo never depends on a separately configured worker service. A dedicated worker can still
  //    run alongside: the outbox is claimed with FOR UPDATE SKIP LOCKED and state changes are optimistic.
  //    Set API_INLINE_WORKER=false to turn this off.
  const local = process.env.RUN_WORKER_IN_PROCESS === 'true' && config.APP_ENV === 'local';
  const demo = config.SANDBOX_DEMO_FINANCING && process.env.API_INLINE_WORKER !== 'false';
  if (local || demo) {
    const worker = app.get(WorkerService);
    void worker.run(local ? 1500 : Number(process.env.WORKER_INTERVAL_MS ?? 2000));
    process.on('SIGTERM', () => worker.stop());
    Logger.log(`In-process worker enabled (${local ? 'local' : 'sandbox demo'})`, 'Bootstrap');
  }
}

main().catch((e) => {
  // Fail closed: refuse to start on unsafe or invalid configuration.
  console.error(JSON.stringify({ level: 'fatal', msg: 'startup_failed', error: (e as Error).message }));
  process.exit(1);
});
