import { randomBytes } from 'node:crypto';

// Set before importing the server so isolated tests never seed from the operator's .env.
process.env.GATE_PASSCODE = randomBytes(32).toString('hex');
