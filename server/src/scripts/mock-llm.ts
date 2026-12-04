// A tiny OpenAI-compatible server used only for tests: it answers with canned tool calls so the
// whole /ask pipeline (guardrails, run, repair, summary streaming, logging) can run without a key.
//   LLM_PROVIDER=openai_compatible LLM_BASE_URL=http://localhost:4010/v1 LLM_MODEL=mock
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 4010);

function planFor(question: string, repairing: boolean) {
  const q = question.toLowerCase();
  if (q.includes('driver') || q.includes('weather')) {
    return { name: 'cannot_answer', args: { reason: 'The trip data has no driver or weather information.', suggestion: 'Try asking about trips by hour or by zone.' } };
  }
  if (q.includes('drop table')) {
    return { name: 'run_sql', args: { sql: 'DROP TABLE trips_clean', title: 'x', chart: { type: 'table', x: '', y: [] } } };
  }
  if (q.includes('broken')) {
    // First attempt has a typo; the repair attempt fixes it.
    return repairing
      ? { name: 'run_sql', args: { sql: 'SELECT pickup_borough, count() AS trips FROM trips_clean GROUP BY pickup_borough ORDER BY trips DESC LIMIT 10', title: 'Trips by borough', chart: { type: 'bar', x: 'pickup_borough', y: ['trips'] } } }
      : { name: 'run_sql', args: { sql: 'SELECT pickup_borough, countt() AS trips FROM trips_clean GROUP BY pickup_borough ORDER BY trips DESC LIMIT 10', title: 'Trips by borough', chart: { type: 'bar', x: 'pickup_borough', y: ['trips'] } } };
  }
  if (q.includes('empty')) {
    return { name: 'run_sql', args: { sql: "SELECT pickup_zone, count() AS trips FROM trips_clean WHERE pickup_zone = 'Nowhere' GROUP BY pickup_zone LIMIT 10", title: 'Empty', chart: { type: 'bar', x: 'pickup_zone', y: ['trips'] } } };
  }
  if (q.includes('zone')) {
    return { name: 'run_sql', args: { sql: 'SELECT pickup_zone, round(sum(total_amount)) AS revenue_usd FROM trips_clean GROUP BY pickup_zone ORDER BY revenue_usd DESC LIMIT 10', title: 'Top pickup zones by revenue', chart: { type: 'bar', x: 'pickup_zone', y: ['revenue_usd'] } } };
  }
  return { name: 'run_sql', args: { sql: 'SELECT pickup_hour, round(avg(fare_amount), 2) AS avg_fare_usd, round(avg(trip_distance_miles), 2) AS avg_distance_miles FROM trips_clean GROUP BY pickup_hour ORDER BY pickup_hour LIMIT 24', title: 'Average fare and distance by hour', chart: { type: 'line', x: 'pickup_hour', y: ['avg_fare_usd', 'avg_distance_miles'] } } };
}

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const payload = JSON.parse(body || '{}');
    const messages: { role: string; content: string }[] = payload.messages ?? [];
    const promptTokens = Math.round(messages.map((m) => m.content).join(' ').length / 4);
    if (payload.tools) {
      const user = messages.filter((m) => m.role === 'user');
      const repairing = user.some((m) => m.content.startsWith('The query failed'));
      const plan = planFor(user[0]?.content ?? '', repairing);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock', object: 'chat.completion', model: 'mock',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: plan.name, arguments: JSON.stringify(plan.args) } }] } }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 60, total_tokens: promptTokens + 60 },
      }));
      return;
    }
    // Summary: stream a canned sentence as SSE chunks.
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const words = 'The busiest hours are in the evening, with average fares around 20 USD and trips of roughly 3 to 4 miles.'.split(' ');
    let i = 0;
    const tick = setInterval(() => {
      if (i < words.length) {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: (i ? ' ' : '') + words[i] } }] })}\n\n`);
        i++;
      } else {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: words.length, total_tokens: promptTokens + words.length } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        clearInterval(tick);
      }
    }, 20);
  });
}).listen(PORT, () => console.log(`mock LLM on http://localhost:${PORT}/v1`));
