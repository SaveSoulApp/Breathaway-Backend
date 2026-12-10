import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { IdentityCryptoModule } from '@core/identity-crypto/identity-crypto.module';
import { BlocksModule } from '@modules/blocks/blocks.module';

import { ChatsController } from './chats.controller';
import { ChatsService } from './chats.service';
import { ChatRoomParticipantGuard } from './guards';
import { ChatCryptoService } from './services/chat-crypto.service';
import { SupabaseAuthService } from './services/supabase-auth.service';

/**
 * Encapsulates real-time E2EE direct messaging between matched users backed by Supabase
 * and PostgreSQL match/block validation.
 *
 * Imports:
 *   - JwtModule: signs short-lived ES256 Supabase Realtime JWTs via `SupabaseAuthService`.
 *   - BlocksModule: enforces mutual block checks before creating rooms or sending messages.
 *   - IdentityCryptoModule: decrypts target identity labels for chat room list display.
 *
 * Exports:
 *   - ChatsService: shared for account deletion cleanup and notification room deep-links.
 *   - ChatCryptoService: AES-256-GCM room key wrapping/unwrapping and message encryption.
 *   - ChatRoomParticipantGuard: authorizes participant access to `:roomId` chat routes.
 */
@Module({
  imports: [JwtModule.register({}), BlocksModule, IdentityCryptoModule],
  controllers: [ChatsController],
  providers: [
    ChatsService,
    SupabaseAuthService,
    ChatCryptoService,
    ChatRoomParticipantGuard,
  ],
  exports: [ChatsService, ChatCryptoService, ChatRoomParticipantGuard],
})
export class ChatsModule {}
