import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureDir } from '../src/paths.js';

const date = new Date(2026, 11, 17, 1, 22, 35);

test('Finder がアプリなどとみなす名前で終わるホストは、フォルダ名の最後の . を _ に変える', () => {
  assert.equal(captureDir('example.vercel.app', date, '/data'), '/data/captures/example.vercel_app/20261217-012235');
  assert.equal(captureDir('example.band', date, '/data'), '/data/captures/example_band/20261217-012235');
});

test('ほかのホストは、ホスト名をそのままフォルダ名にする', () => {
  assert.equal(captureDir('example.com', date, '/data'), '/data/captures/example.com/20261217-012235');
  assert.equal(captureDir('app.notion.com', date, '/data'), '/data/captures/app.notion.com/20261217-012235');
});
