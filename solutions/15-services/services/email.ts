// 第 15 章「一緒にやってみる」のメール API の代わりになる service。
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { defineService } from 'e2e';

/** Testing Sandbox のバックエンドがメール API へ送る本文の形。 */
type VerificationEmail = {
  to: string;
  subject: string;
  code: string;
  text: string;
};

export const email = defineService({
  async *start({ signal }) {
    const emails: VerificationEmail[] = [];

    // メール API の代わりに、届いた本文を配列に貯めるだけの HTTP サーバーを立てる
    const server = createServer(async (request, response) => {
      emails.push(JSON.parse(await text(request)));
      response.end();
    });

    server.listen({ port: 0, host: '127.0.0.1', signal });
    await once(server, 'listening', { signal });

    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The email server has no TCP address.');
    }

    const received = (to: string) => emails.filter((message) => message.to === to);

    yield {
      url: `http://127.0.0.1:${address.port}`,
      createInbox: () => ({ address: `${randomUUID()}@example.test` }),
      received,
      waitForEmail: async (to: string) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          const latest = received(to).at(-1);
          if (latest !== undefined) {
            return latest;
          }
          await setTimeout(100);
        }
        throw new Error(`no email to ${to} arrived within 10 seconds`);
      },
    };

    server.close();
    await once(server, 'close');
  },
});
