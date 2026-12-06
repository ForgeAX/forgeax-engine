import { parentPort, workerData } from 'node:worker_threads';
import { prepareShaderProgramCompiler } from '../../../shader-compiler/dist/program.mjs';

const compiler = prepareShaderProgramCompiler().then((result) => result.unwrap());

parentPort?.on('message', async (rows) => {
  try {
    const prepared = await compiler;
    const entries = rows.map(({ key, defines }) => {
      const result = prepared.compile(workerData.template, defines);
      if (!result.ok) throw Error(`${key}: ${result.error.message}`);
      return [key, result.value.manifestEntry.wgsl];
    });
    parentPort?.postMessage({ entries });
  } catch (error) {
    parentPort?.postMessage({ error: String(error) });
  }
});
