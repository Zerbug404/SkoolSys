import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'node:path';
import { initDatabase } from './db/database.js';
import { getAllowedAppOrigins } from './config/authConfig.js';
import authRoutes from './routes/auth.js';
import academicRoutes from './routes/academic.js';
import studentRoutes from './routes/students.js';
import attendanceRoutes from './routes/attendance.js';
import adminRoutes from './routes/admin.js';
import classroomStatusRoutes from './routes/classroomStatus.js';
import settingsRoutes from './routes/settings.js';

export function createApp(): express.Application {
  const app = express();

  // Initialize SQLite Schema & run pending migrations
  initDatabase();

  // Reverse-proxy IP accuracy for rate limiting & audit logs
  app.set('trust proxy', process.env.TRUST_PROXY === 'false' ? false : 1);

  // Security headers (allow Google Identity Services script, popup communication & frame)
  const defaultDirectives = helmet.contentSecurityPolicy.getDefaultDirectives();
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    contentSecurityPolicy: {
      directives: {
        ...defaultDirectives,
        'script-src': ["'self'", 'https://accounts.google.com/gsi/client'],
        'frame-src': ["'self'", 'https://accounts.google.com'],
        'connect-src': ["'self'", 'https://accounts.google.com'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://accounts.google.com/gsi/style'],
        'img-src': ["'self'", 'data:', 'https:']
      }
    }
  }));

  // Explicit CORS origin allowlist (never blind-reflect arbitrary origins)
  const allowedOrigins = new Set(getAllowedAppOrigins());
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${origin} is not allowed by CORS policy.`));
    },
    credentials: true
  }));

  // Tight body & Origin enforcement on /api/auth endpoints
  app.use('/api/auth', express.json({ limit: '64kb' }), (req, res, next) => {
    const originHeader = req.headers.origin;
    if (originHeader && !allowedOrigins.has(originHeader)) {
      res.status(403).json({ error: 'Untrusted origin rejected on auth route.', code: 'UNTRUSTED_ORIGIN' });
      return;
    }
    if (
      process.env.NODE_ENV === 'production' &&
      ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) &&
      !originHeader
    ) {
      const referer = req.headers.referer;
      let refererOrigin = '';
      if (referer) {
        try {
          refererOrigin = new URL(referer).origin;
        } catch {
          refererOrigin = '';
        }
      }
      if (!refererOrigin || !allowedOrigins.has(refererOrigin)) {
        res.status(403).json({ error: 'Missing trusted Origin header for auth mutation.', code: 'MISSING_ORIGIN' });
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Health Check Endpoint
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'healthy',
      system: 'SkoolSys Management System MVP',
      version: '2.0.3',
      timestamp: new Date().toISOString()
    });
  });

  // Mount API Sub-Routers
  app.use('/api/auth', authRoutes);
  app.use('/api/academic', academicRoutes);
  app.use('/api/students', studentRoutes);
  app.use('/api/attendance', attendanceRoutes);
  app.use('/api/admin/settings', settingsRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/classroom-status', classroomStatusRoutes);

  if (process.env.NODE_ENV === 'production') {
    const frontendDir = path.resolve(__dirname, '../../client/dist');
    const indexFile = path.join(frontendDir, 'index.html');

    app.use(express.static(frontendDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/') || !req.accepts('html')) {
        next();
        return;
      }
      res.sendFile(indexFile, (err) => {
        if (err) next(err);
      });
    });
  }

  // Global Error Handler
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.message?.includes('not allowed by CORS policy')) {
      res.status(403).json({ error: 'Cross-origin request blocked by CORS policy.' });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload exceeds allowed size limit.', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    console.error('Unhandled server error:', err);
    const isProd = process.env.NODE_ENV === 'production';
    res.status(500).json({
      error: 'Internal Server Error',
      message: isProd ? 'An unexpected error occurred.' : (err.message || 'An unexpected error occurred.')
    });
  });

  return app;
}
