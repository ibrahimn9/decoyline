import { config } from 'zod';

// The page's policy forbids building code from text, which zod would try first. This has to run
// before any schema is made, so main.tsx imports it first.
config({ jitless: true });
