// 第 00 章「自分でやってみる」の解答例。自分で書いてから見ること。
import { setTimeout } from 'node:timers/promises';

const user = { name: 'alice', plan: 'Free' };
const { name, plan } = user;

// 第 4 節の new Promise を使う書き方でも動作は同じ
function wait(ms: number) {
  return setTimeout(ms);
}

async function main() {
  await wait(300);
  await wait(300);
  console.log(`${name} is on the ${plan} plan`);
}

await main();
