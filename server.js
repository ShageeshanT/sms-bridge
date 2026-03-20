const express = require('express');
const twilio = require('twilio');

const app = express();
const PORT = process.env.PORT || 3000;

const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_PHONE_NUMBER = process.env.TWILIO_PHONE_NUMBER || '+18148004310';
const OPENCLAW_URL = process.env.OPENCLAW_URL || 'https://openclaw-main-production-127d.up.railway.app';
const OPENCLAW_HOOKS_TOKEN = process.env.OPENCLAW_HOOKS_TOKEN;
const OPENCLAW_GATEWAY_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN;

const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// Parse URL-encoded bodies (Twilio sends form data)
app.use('/sms', express.urlencoded({ extended: false }));
app.use(express.json());

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Twilio webhook signature validation middleware (disabled for testing)
function validateTwilioSignature(req, res, next) {
  const signature = req.headers['x-twilio-signature'];
  const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

  if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, url, req.body)) {
    console.warn(`Twilio signature mismatch (validation disabled) — URL used: ${url}`);
  }
  next();
}

// SMS webhook endpoint
app.post('/sms', validateTwilioSignature, (req, res) => {
  const from = req.body.From;
  const body = req.body.Body;

  console.log(`SMS received from ${from}: ${body}`);

  // Immediately return empty TwiML so Twilio doesn't retry
  res.type('text/xml').send('<Response></Response>');

  // Process async
  handleIncomingSms(from, body).catch(err => {
    console.error(`Error handling SMS from ${from}:`, err);
  });
});

async function handleIncomingSms(from, body) {
  // 1. Fire hook to OpenClaw
  const runId = await fireHook(from, body);
  if (!runId) {
    await sendSms(from, 'Sorry, something went wrong. Please try again.');
    return;
  }

  console.log(`Hook fired for ${from}, runId: ${runId}`);

  // 2. Poll for reply
  const reply = await pollForReply(from, runId);

  // 3. Send reply via Twilio
  await sendSms(from, reply);
}

async function fireHook(from, message) {
  const sessionKey = `sms:${from}`;

  try {
    const res = await fetch(`${OPENCLAW_URL}/hooks/agent`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENCLAW_HOOKS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message,
        name: `SMS (${from})`,
        sessionKey,
        wakeMode: 'now',
        deliver: false,
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      console.error(`Hook API error ${res.status}: ${text}`);
      return null;
    }

    const data = await res.json();
    console.log(`Hook response:`, data);
    return data.runId;
  } catch (err) {
    console.error('Failed to fire hook:', err);
    return null;
  }
}

async function pollForReply(from, runId) {
  const sessionKey = `sms:${from}`;
  const pollInterval = 2000;
  const timeout = 30000;
  const startTime = Date.now();

  // Grab the initial message count so we know which messages are new
  let baselineCount = 0;
  try {
    const initial = await fetchMessages(sessionKey);
    baselineCount = initial.length;
  } catch (err) {
    console.warn('Could not fetch baseline messages:', err);
  }

  while (Date.now() - startTime < timeout) {
    await sleep(pollInterval);

    try {
      const messages = await fetchMessages(sessionKey);

      // Look for new assistant messages after our baseline
      if (messages.length > baselineCount) {
        const newMessages = messages.slice(baselineCount);
        const assistantMsg = newMessages.find(
          m => m.role === 'assistant' && m.content && m.content.trim()
        );
        if (assistantMsg) {
          console.log(`Got reply for ${from}: ${assistantMsg.content.substring(0, 100)}...`);
          return assistantMsg.content;
        }
      }
    } catch (err) {
      console.warn('Poll error:', err);
    }
  }

  console.warn(`Polling timed out for ${from}`);
  return "Sorry, I'm taking a while to think. Try again in a moment.";
}

async function fetchMessages(sessionKey) {
  const res = await fetch(
    `${OPENCLAW_URL}/api/sessions/${encodeURIComponent(sessionKey)}/messages`,
    {
      headers: {
        'Authorization': `Bearer ${OPENCLAW_GATEWAY_TOKEN}`,
      },
    }
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Messages API error ${res.status}: ${text}`);
  }

  return res.json();
}

async function sendSms(to, body) {
  // SMS max is 1600 chars; split into multiple messages if longer
  const maxLen = 1600;
  const parts = [];

  for (let i = 0; i < body.length; i += maxLen) {
    parts.push(body.substring(i, i + maxLen));
  }

  for (const part of parts) {
    try {
      const msg = await twilioClient.messages.create({
        body: part,
        from: TWILIO_PHONE_NUMBER,
        to,
      });
      console.log(`SMS sent to ${to}, SID: ${msg.sid}`);
    } catch (err) {
      console.error(`Failed to send SMS to ${to}:`, err);
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SMS Bridge listening on port ${PORT}`);
  console.log(`OpenClaw URL: ${OPENCLAW_URL}`);
  console.log(`Twilio number: ${TWILIO_PHONE_NUMBER}`);
});
