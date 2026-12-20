#!/usr/bin/env node
import { start } from '../src/main.js';
start().catch((e) => { console.error(e.message); process.exit(1); });
