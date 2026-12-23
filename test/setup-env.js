import { config } from 'dotenv';

// Integration tests read DATABASE_URL / TEST_DATABASE_URL from .env when present.
config({ quiet: true });
