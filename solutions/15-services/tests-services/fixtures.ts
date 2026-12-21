// 第 15 章「一緒にやってみる」の、config の型を services に付けるフィクスチャ。
import { test as base } from 'e2e';
import type config from '../e2e.services.config.ts';

export const test = base.extend<{}, {}, typeof config>({});
