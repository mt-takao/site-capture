import { homedir } from 'node:os';
import { join } from 'node:path';

// 設計書 3.2「保存データ」。保存先のルートは環境変数 SITE_CAPTURE_HOME で変えられる
export function dataRoot(): string {
  return process.env.SITE_CAPTURE_HOME ?? join(homedir(), 'SiteCapture');
}

export function databasePath(root = dataRoot()): string {
  return join(root, 'site-capture.db');
}

// 例: ~/SiteCapture/captures/example.com/20261030-153012
export function captureDir(host: string, date: Date, root = dataRoot()): string {
  return join(root, 'captures', hostFolderName(host), timestamp(date));
}

// macOS の Finder は、名前がこれらで終わるフォルダをアプリや書類とみなし、開いても中身を見せない。
// ドメインの末尾と重なるもの（xxx.vercel.app、xxx.netlify.app など）は、最後の . を _ に変える。例: xxx.vercel_app
const PACKAGE_SUFFIX = /\.(app|band|download)$/i;

export function hostFolderName(host: string): string {
  return host.replace(PACKAGE_SUFFIX, '_$1');
}

function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ログイン状態（storageState）の保存先。Cookie が入るので、フォルダは本人だけが開ける権限にする
export function authDir(root = dataRoot()): string {
  return join(root, 'auth');
}
