import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export type Json = string | number | boolean | null | Fields | readonly Json[];
export interface Fields {
  readonly [key: string]: Json;
}
export function object(value: unknown): value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}
export function fields(value: unknown, allowed?: readonly string[]): Fields {
  if (!object(value)) throw new Error('Expected a JSON object');
  for (const key of Object.keys(value)) {
    if (['constructor', '__proto__', 'prototype'].includes(key) || (allowed && !allowed.includes(key)))
      throw new Error('Invalid field: ' + key);
  }
  return value;
}
export function parse(text: string): Fields {
  if (Buffer.byteLength(text) > 1_048_576) throw new Error('JSON exceeds 1 MiB');
  const value: unknown = JSON.parse(text);
  return fields(value);
}
export function word(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid or missing ' + label);
  return value;
}
export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
export function format(value: object): string {
  return JSON.stringify(value, null, 2) + '\n';
}
export interface Change {
  readonly file: string;
  readonly before: string | null;
  readonly after: string | null;
}
export class Workspace {
  readonly root: string;
  constructor(root: string) {
    if (fs.lstatSync(path.resolve(root)).isSymbolicLink()) throw new Error('Workspace root cannot be a symlink');
    this.root = fs.realpathSync(root);
    if (!fs.statSync(this.root).isDirectory()) throw new Error('Workspace must be a directory');
  }
  path(file: string): string {
    let cursor = this.root;
    const parts = file.split('/');
    for (const part of parts) {
      if (
        !/^(?:[a-zA-Z0-9_@][a-zA-Z0-9._@-]{0,149}|\.harness-spi)$/.test(part) ||
        ['node_modules', 'vendor'].includes(part) ||
        part.endsWith('.')
      )
        throw new Error('Unsafe path ' + file);
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))))
        throw new Error('Unsupported link or file ' + file);
    }
    return cursor;
  }
  read(file: string): string {
    const target = this.path(file);
    const info = fs.statSync(target);
    if (!info.isFile() || info.size > 1_048_576)
      throw new Error('Expected regular file up to 1 MiB: ' + file);
    const data = fs.readFileSync(target);
    const text = data.toString('utf8');
    if (!Buffer.from(text).equals(data) || text.includes('\0'))
      throw new Error('Expected UTF-8 source: ' + file);
    return text;
  }
  current(file: string): string | null {
    return fs.existsSync(this.path(file)) ? this.read(file) : null;
  }
  private install(change: Change): void {
    const { file, before, after } = change;
    if (this.current(file) !== before) throw new Error('Concurrent change at ' + file);
    const target = this.path(file);
    if (after === null) {
      fs.unlinkSync(target);
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    this.path(file);
    if (before === null) {
      fs.writeFileSync(target, after, { flag: 'wx', mode: 0o600 });
      return;
    }
    const stage = target + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(stage, after, { flag: 'wx', mode: 0o600 });
      fs.chmodSync(stage, fs.statSync(target).mode & 0o777);
      if (this.read(file) !== before) throw new Error('Concurrent change at ' + file);
      fs.renameSync(stage, target);
    } finally {
      if (fs.existsSync(stage)) fs.unlinkSync(stage);
    }
  }
  commit(changes: readonly Change[]): void {
    if (new Set(changes.map((c) => c.file)).size !== changes.length) throw new Error('Conflicting paths');
    for (const change of changes)
      if (this.current(change.file) !== change.before)
        throw new Error('Unexpected contents at ' + change.file);
    const applied: Change[] = [];
    try {
      for (const change of changes) {
        this.install(change);
        applied.push(change);
      }
    } catch (error) {
      const failed: string[] = [];
      for (const { file, before, after } of applied.reverse()) {
        try {
          this.install({ file, before: after, after: before });
        } catch {
          failed.push(file);
        }
      }
      if (failed.length) throw new Error('Partial write. Check ' + failed.join(', '), { cause: error });
      throw error;
    }
  }
}
