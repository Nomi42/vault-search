const isTTY = process.stderr.isTTY ?? false;

type Level = 'info' | 'warn' | 'error' | 'debug';

function timestamp(): string {
  return new Date().toISOString();
}

export function log(level: Level, component: string, message: string): void {
  const line = `${timestamp()} [${level.toUpperCase()}] [${component}] ${message}\n`;
  process.stderr.write(line);
}

export function progress(component: string, message: string): void {
  if (isTTY) {
    process.stderr.write(`\r[${component}] ${message}`);
  } else {
    log('info', component, message);
  }
}

export function progressDone(): void {
  if (isTTY) process.stderr.write('\n');
}
