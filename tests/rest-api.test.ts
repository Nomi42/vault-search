import { describe, it, expect } from 'vitest';

// These tests hit the running vault-search instance on localhost:11236.
// They are integration tests — vault-search must be running.

const BASE = 'http://localhost:11236';

describe('REST API', () => {
  describe('GET /api/status', () => {
    it('returns index health data', async () => {
      const res = await fetch(`${BASE}/api/status`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveProperty('total');
      expect(data).toHaveProperty('indexed');
      expect(data).toHaveProperty('version');
      expect(typeof data.total).toBe('number');
    });
  });

  describe('POST /api/search', () => {
    it('returns results for a broad query', async () => {
      const res = await fetch(`${BASE}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'docker', mode: 'hybrid', limit: 5 }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveProperty('results');
      expect(Array.isArray(data.results)).toBe(true);
      if (data.results.length > 0) {
        expect(data.results[0]).toHaveProperty('path');
        expect(data.results[0]).toHaveProperty('score');
      }
    });

    it('returns 200 with empty results for nonsense query', async () => {
      const res = await fetch(`${BASE}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'xyzzy_nonexistent_term_12345' }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.results).toEqual([]);
    });

    it('accepts filter parameter', async () => {
      const res = await fetch(`${BASE}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'test', filter: { type: 'research' }, limit: 3 }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toHaveProperty('results');
    });
  });

  describe('POST /api/read', () => {
    it('returns note content for a valid path', async () => {
      // First search to find a real note path
      const searchRes = await fetch(`${BASE}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'docker', limit: 1 }),
      });
      const searchData = await searchRes.json();
      if (searchData.results.length === 0) return; // skip if vault empty

      const notePath = searchData.results[0].path;
      const res = await fetch(`${BASE}/api/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [notePath] }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.results).toHaveLength(1);
      expect(data.results[0].found).toBe(true);
      expect(data.results[0]).toHaveProperty('content');
      expect(data.results[0]).toHaveProperty('title');
    });

    it('returns found:false for missing path', async () => {
      const res = await fetch(`${BASE}/api/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['nonexistent/path.md'] }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.results[0].found).toBe(false);
    });

    it('returns 400 when paths is missing', async () => {
      const res = await fetch(`${BASE}/api/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });
  });
});
