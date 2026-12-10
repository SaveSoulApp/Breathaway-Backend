import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import * as admin from 'firebase-admin';

import { FirebaseService } from './firebase.service';

/**
 * Encapsulates Firebase Admin SDK initialization and messaging/auth wrappers.
 *
 * Imports:
 *   - ConfigModule: supplies `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY`
 *     (normalizing escaped `\n` sequences for the `FIREBASE_ADMIN_APP` provider).
 * Exports:
 *   - FirebaseService: verifies Firebase ID tokens and dispatches FCM notifications.
 *   - FIREBASE_ADMIN_APP: raw `admin.app.App` instance for injection and lifecycle cleanup.
 */
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: 'FIREBASE_ADMIN_APP',
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        if (admin.apps.length) {
          return admin.app();
        }

        const privateKey = configService
          .get<string>('FIREBASE_PRIVATE_KEY')
          ?.replace(/\\n/g, '\n');

        return admin.initializeApp({
          credential: admin.credential.cert({
            projectId: configService.get('FIREBASE_PROJECT_ID'),
            clientEmail: configService.get('FIREBASE_CLIENT_EMAIL'),
            privateKey: privateKey,
          }),
        });
      },
    },
    FirebaseService,
  ],
  exports: [FirebaseService, 'FIREBASE_ADMIN_APP'],
})
export class FirebaseModule {}
