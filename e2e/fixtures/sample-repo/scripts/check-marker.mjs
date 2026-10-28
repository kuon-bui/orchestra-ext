import { accessSync } from 'node:fs';
try {
  accessSync('src/marker.txt');
  console.log('marker present');
} catch {
  console.error('FAIL missing src/marker.txt');
  process.exit(1);
}
