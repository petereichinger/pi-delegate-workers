import { createInterface } from 'node:readline';

const send = (event) => process.stdout.write(JSON.stringify(event) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.type === 'prompt') {
    if (command.message !== 'wait') send({ type: 'response', id: command.id, success: true, data: { disposition: 'started' } });
  } else if (command.type === 'steer') {
    if (command.message === 'pending') continue;
    if (command.message === 'settle') { send({ type: 'agent_settled' }); continue; }
    if (command.message === 'reject') send({ type: 'response', id: command.id, success: false, error: 'steer rejected' });
    else send({ type: 'response', id: command.id, success: true, data: { disposition: command.message } });
  } else if (command.type === 'clear_queue' || command.type === 'abort') {
    send({ type: 'response', id: command.id, success: true });
    if (command.type === 'abort') send({ type: 'agent_settled' });
  }
}
