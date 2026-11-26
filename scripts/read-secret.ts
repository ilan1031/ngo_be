// Reads a password from the terminal, showing a * for each character so typing is visible.
export interface SecretInput extends NodeJS.ReadableStream {
  setRawMode?: (raw: boolean) => unknown;
}

export function readSecret(question: string, input: SecretInput = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<string> {
  output.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error?: Error) => {
      input.removeListener('data', onData);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      // Arrow and function keys arrive as escape sequences; leave them out.
      const typed = String(chunk).replace(/\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])?/g, '');
      for (const char of typed) {
        if (char === '\r' || char === '\n') return finish();
        if (char === '\x03') return finish(new Error('Cancelled. Nothing was changed.'));
        if (char === '\x7f' || char === '\b') {
          if (value) {
            value = value.slice(0, -1);
            output.write('\b \b');
          }
        } else if (char >= ' ') {
          value += char;
          output.write('*');
        }
      }
    };
    input.setRawMode?.(true);
    input.on('data', onData);
    input.resume();
  });
}
