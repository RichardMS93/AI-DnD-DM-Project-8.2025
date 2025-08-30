import 'dotenv/config';
import fs from 'node:fs';
import OpenAI from 'openai';

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

async function main() {
  const resp = await client.audio.speech.create({
    model: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
    voice: process.env.OPENAI_TTS_VOICE || 'alloy',
    input: 'This is a quick TTS sanity test.',
    format: 'mp3'
  });
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync('tts-test.mp3', buf);
  console.log('Wrote tts-test.mp3');
}

main().catch(err => {
  console.error('Quick TTS failed:', err?.response?.data || err);
});
