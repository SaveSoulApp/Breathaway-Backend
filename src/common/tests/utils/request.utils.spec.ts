import { extractClientIp } from '@common/utils/request.utils';

describe('extractClientIp', () => {
  it('should return undefined if req is undefined', () => {
    expect(extractClientIp(undefined as unknown as any)).toBeUndefined();
  });

  it('should ignore spoofable CF-Connecting-IP and X-Real-IP headers and prefer X-Forwarded-For', () => {
    const req = {
      headers: {
        'cf-connecting-ip': '49.43.243.125',
        'x-real-ip': '198.51.100.1',
        'x-forwarded-for': '203.0.113.195',
      },
      ip: '10.0.0.1',
    };
    expect(extractClientIp(req)).toBe('203.0.113.195');
  });

  it('should ignore CF-Connecting-IP and X-Real-IP and fallback to req.ip when X-Forwarded-For is absent', () => {
    const req = {
      headers: {
        'cf-connecting-ip': '49.43.243.125',
        'x-real-ip': '198.51.100.1',
      },
      ip: '203.0.113.50',
    };
    expect(extractClientIp(req)).toBe('203.0.113.50');
  });

  it('should extract rightmost public IP from multi-hop X-Forwarded-For chain (resistant to spoofed leftmost header)', () => {
    const req = {
      headers: {
        'x-forwarded-for': '49.43.243.125, 44.192.105.200',
      },
    };
    expect(extractClientIp(req)).toBe('44.192.105.200');
  });

  it('should skip trailing internal link-local or loopback proxy hops at the right of X-Forwarded-For', () => {
    const req = {
      headers: {
        'x-forwarded-for': '198.51.100.99, 49.43.243.125, 169.254.1.1',
      },
    };
    expect(extractClientIp(req)).toBe('49.43.243.125');
  });

  it('should extract rightmost public IP from array X-Forwarded-For header', () => {
    const req = {
      headers: {
        'x-forwarded-for': ['49.43.243.125, 44.192.105.200'],
      },
    };
    expect(extractClientIp(req)).toBe('44.192.105.200');
  });

  it('should fallback to rightmost entry when all entries in X-Forwarded-For are internal (e.g. local dev / testing)', () => {
    const req = {
      headers: {
        'x-forwarded-for': '127.0.0.1, 10.0.0.1',
      },
    };
    expect(extractClientIp(req)).toBe('10.0.0.1');
  });

  it('should reject invalid non-IP strings in forwarding headers and req.ip', () => {
    const req = {
      headers: {
        'x-forwarded-for': '../../batch?foo=bar, user:123:evil',
      },
      ip: 'not-an-ip',
      socket: { remoteAddress: '203.0.113.10' },
    };
    expect(extractClientIp(req)).toBe('203.0.113.10');
  });

  it('should fallback to req.ip when headers are missing', () => {
    const req = {
      headers: {},
      ip: '10.0.0.4',
    };
    expect(extractClientIp(req)).toBe('10.0.0.4');
  });

  it('should fallback to req.socket.remoteAddress when req.ip and headers are missing', () => {
    const req = {
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
    };
    expect(extractClientIp(req)).toBe('127.0.0.1');
  });

  it('should strip IPv4 port numbers from X-Forwarded-For', () => {
    const req = {
      headers: {
        'x-forwarded-for': '49.43.243.125:443, 44.192.105.200:8080',
      },
    };
    expect(extractClientIp(req)).toBe('44.192.105.200');
  });

  it('should strip IPv4 port numbers from req.ip', () => {
    const req = {
      headers: {},
      ip: '203.0.113.195:443',
    };
    expect(extractClientIp(req)).toBe('203.0.113.195');
  });

  it('should strip bracketed IPv6 port numbers', () => {
    const req = {
      headers: {
        'x-forwarded-for': '[2001:db8::1]:8080',
      },
    };
    expect(extractClientIp(req)).toBe('2001:db8::1');
  });

  it('should handle sparse arrays and empty elements in X-Forwarded-For', () => {
    const req = {
      headers: {
        'x-forwarded-for': ['', '   ', '203.0.113.195'],
      },
    };
    expect(extractClientIp(req)).toBe('203.0.113.195');
  });
});
