import fs from 'node:fs';

/**
 * Stream a request body to a file with a hard byte cap.
 *
 * A restore upload is whatever file the reader picked, so the size is checked
 * while the bytes arrive: a wrong file (a video, a zip) is refused without ever
 * being held in memory, and an upload that dies half-way leaves a file that the
 * caller's `finally` removes. Nothing here decides what the file is.
 */
export async function streamBodyToFile(body: ReadableStream<Uint8Array> | null, file: string, cap: number): Promise<'ok' | 'too-large'> {
  const out = await fs.promises.open(file, 'r+');
  try {
    if (!body) return 'ok';
    const reader = body.getReader();
    let total = 0;
    let position = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          await reader.cancel().catch(() => undefined);
          return 'too-large';
        }
        let written = 0;
        while (written < value.byteLength) {
          const { bytesWritten } = await out.write(value, written, value.byteLength - written, position + written);
          written += bytesWritten;
        }
        position += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return 'ok';
  } finally {
    await out.close();
  }
}
