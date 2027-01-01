import { Test, TestingModule } from '@nestjs/testing';

import { LoggerService } from '@core/logger';

import { ChatsController } from '../chats.controller';
import { ChatsService } from '../chats.service';
import { CreateMessageRequestDto } from '../dto/request/create-message.request.dto';
import { DeleteMessagesRequestDto } from '../dto/request/delete-messages.request.dto';
import { GetMessagesRequestDto } from '../dto/request/get-messages.request.dto';
import { GetRoomsRequestDto } from '../dto/request/get-rooms.request.dto';
import { MarkMessageReadRequestDto } from '../dto/request/mark-message-read.request.dto';
import { ChatRoomRecord } from '../interfaces';
import { SupabaseAuthService } from '../services/supabase-auth.service';

describe('ChatsController', () => {
  let controller: ChatsController;
  let chatsService: jest.Mocked<ChatsService>;
  let supabaseAuthService: jest.Mocked<SupabaseAuthService>;

  const mockRoom: ChatRoomRecord = {
    id: 'room-1',
    userOneId: 'user-1',
    userTwoId: 'user-2',
    wrappedRoomKey: 'd3JhcHBlZEtleQ==',
    roomKeyId: 'chat_v1',
  };

  beforeEach(async () => {
    const mockChatsService = {
      sendMessage: jest.fn(),
      markMessageRead: jest.fn(),
      getRooms: jest.fn(),
      getUnreadCount: jest.fn(),
      getMessages: jest.fn(),
      getRoomKey: jest.fn(),
      deleteMessages: jest.fn(),
    };

    const mockSupabaseAuthService = {
      generateToken: jest.fn(),
    };

    const mockLoggerService = {
      forContext: jest.fn().mockReturnThis(),
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ChatsController],
      providers: [
        { provide: ChatsService, useValue: mockChatsService },
        { provide: SupabaseAuthService, useValue: mockSupabaseAuthService },
        { provide: LoggerService, useValue: mockLoggerService },
      ],
    }).compile();

    controller = module.get<ChatsController>(ChatsController);
    chatsService = module.get(ChatsService);
    supabaseAuthService = module.get(SupabaseAuthService);
  });

  describe('getSupabaseToken', () => {
    it('should return the token for the user', () => {
      const mockToken = 'mock-jwt-token';
      supabaseAuthService.generateToken.mockReturnValue(mockToken);

      const result = controller.getSupabaseToken('user-1');

      expect(supabaseAuthService.generateToken).toHaveBeenCalledWith('user-1');
      expect(result).toEqual({ token: mockToken });
    });
  });

  describe('sendMessage', () => {
    it('should delegate to chatsService and return the message', async () => {
      const mockDto: CreateMessageRequestDto = {
        targetUserId: 'user-2',
        content: 'hello',
      };
      const mockMessage = { id: 'msg-1', content: 'hello' };

      chatsService.sendMessage.mockResolvedValue(mockMessage as any);

      const result = await controller.sendMessage('user-1', mockDto);

      expect(chatsService.sendMessage).toHaveBeenCalledWith('user-1', mockDto);
      expect(result).toEqual(mockMessage);
    });
  });

  describe('markMessagesRead', () => {
    it('should delegate to chatsService and return success', async () => {
      const mockDto: MarkMessageReadRequestDto = { messageId: 'msg-1' };

      chatsService.markMessageRead.mockResolvedValue({ success: true } as any);

      const result = await controller.markMessagesRead(
        'user-1',
        mockRoom,
        mockDto,
      );

      expect(chatsService.markMessageRead).toHaveBeenCalledWith(
        'user-1',
        mockRoom,
        mockDto,
      );
      expect(result).toEqual({ success: true });
    });
  });

  describe('getRooms', () => {
    it('should delegate to chatsService and return rooms', async () => {
      const mockQuery: GetRoomsRequestDto = { limit: 20 };
      const mockResponse = {
        rooms: [
          {
            id: 'room-1',
            userOneId: 'user-1',
            userTwoId: 'user-2',
            otherUser: {
              id: 'user-2',
              firstName: 'Jane',
              lastName: 'Doe',
            },
            unreadCount: 1,
            lastMessage: {
              id: 'msg-1',
              senderId: 'user-2',
              content: 'Hey!',
              createdAt: '2026-01-01T00:00:00.000Z',
              readAt: null,
            },
          },
        ],
      };

      chatsService.getRooms.mockResolvedValue(mockResponse as any);

      const result = await controller.getRooms('user-1', mockQuery);

      expect(chatsService.getRooms).toHaveBeenCalledWith('user-1', mockQuery);
      expect(result).toEqual(mockResponse);
    });
  });

  describe('getUnreadCount', () => {
    it('should delegate to chatsService and return unread counts', async () => {
      const mockResponse = { unreadCount: 4, unreadRoomsCount: 2 };
      chatsService.getUnreadCount.mockResolvedValue(mockResponse);

      const result = await controller.getUnreadCount('user-1');

      expect(chatsService.getUnreadCount).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(mockResponse);
    });
  });

  describe('getMessages', () => {
    it('should delegate to chatsService and return messages', async () => {
      const mockQuery: GetMessagesRequestDto = { limit: 20 };
      const mockResponse = { messages: [], nextCursor: null };

      chatsService.getMessages.mockResolvedValue(mockResponse as any);

      const result = await controller.getMessages(
        'user-1',
        mockRoom,
        mockQuery,
      );

      expect(chatsService.getMessages).toHaveBeenCalledWith(
        'user-1',
        mockRoom,
        mockQuery,
      );
      expect(result).toEqual(mockResponse);
    });
  });

  describe('getRoomKey', () => {
    it('should delegate to chatsService and return the room key', async () => {
      const mockResponse = {
        roomId: 'room-1',
        key: 'dGhpcy1pcy1hLTMyLWJ5dGUtYWVzLTI1Ni1rZXk=',
        algorithm: 'AES-GCM-256',
      };

      chatsService.getRoomKey.mockResolvedValue(mockResponse as any);

      const result = await controller.getRoomKey('user-1', mockRoom);

      expect(chatsService.getRoomKey).toHaveBeenCalledWith('user-1', mockRoom);
      expect(result).toEqual(mockResponse);
    });
  });

  describe('deleteMessages', () => {
    it('should delegate batch deletion to chatsService', async () => {
      const mockDto: DeleteMessagesRequestDto = {
        messageIds: ['msg-1', 'msg-2'],
      };
      const mockResponse = { success: true, deletedCount: 2 };

      chatsService.deleteMessages.mockResolvedValue(mockResponse as any);

      const result = await controller.deleteMessages(
        'user-1',
        mockRoom,
        mockDto,
      );

      expect(chatsService.deleteMessages).toHaveBeenCalledWith(
        'user-1',
        mockRoom,
        mockDto,
      );
      expect(result).toEqual(mockResponse);
    });
  });

  describe('deleteSingleMessage', () => {
    it('should wrap single messageId into DeleteMessagesRequestDto and delegate to chatsService', async () => {
      const mockResponse = { success: true, deletedCount: 1 };

      chatsService.deleteMessages.mockResolvedValue(mockResponse as any);

      const result = await controller.deleteSingleMessage(
        'user-1',
        mockRoom,
        'msg-1',
      );

      expect(chatsService.deleteMessages).toHaveBeenCalledWith(
        'user-1',
        mockRoom,
        { messageIds: ['msg-1'] },
      );
      expect(result).toEqual(mockResponse);
    });
  });
});
