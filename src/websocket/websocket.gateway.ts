import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { isCorsOriginAllowed } from '../common/cors-origin';

@WebSocketGateway({
  cors: {
    origin: (origin, callback) => {
      if (!origin) {
        return callback(null, true);
      }

      const allowedOrigins = (process.env.CORS_ORIGINS ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      return callback(
        null,
        isCorsOriginAllowed(
          origin,
          allowedOrigins,
          process.env.NODE_ENV === 'production',
          process.env.CORS_ALLOW_LOCALHOST?.toLowerCase() === 'true',
        ),
      );
    },
  },
  namespace: '/ws',
})
export class WebsocketGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server!: Server;
  private readonly logger = new Logger(WebsocketGateway.name);
  private userSockets = new Map<string, string>(); // userId → socketId

  constructor(
    private jwtService: JwtService,
    private cfg: ConfigService,
  ) {}

  handleConnection(client: Socket) {
    this.logger.debug(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    for (const [userId, socketId] of this.userSockets.entries()) {
      if (socketId === client.id) {
        this.userSockets.delete(userId);
        break;
      }
    }
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('identify')
  async handleIdentify(
    @MessageBody() data: { token: string },
    @ConnectedSocket() client: Socket,
  ) {
    try {
      const payload = this.jwtService.verify(data.token, {
        secret: this.cfg.get('JWT_ACCESS_SECRET'),
      });
      const userId = payload.sub;
      this.userSockets.set(userId, client.id);
      client.join(`user:${userId}`);
      return { event: 'identified', data: { user_id: userId } };
    } catch (error) {
      this.logger.warn(`WebSocket identify failed: ${error}`);
      client.disconnect(true);
      return { event: 'error', data: { message: 'Unauthorized' } };
    }
  }

  emitToUser(userId: string, event: string, data: any) {
    this.server.to(`user:${userId}`).emit(event, data);
  }

  emitTransactionUpdate(userId: string, transaction: any) {
    this.emitToUser(userId, 'transaction:update', transaction);
  }

  emitEscrowUpdate(userId: string, escrow: any) {
    this.emitToUser(userId, 'escrow:update', escrow);
  }

  emitBalanceUpdate(userId: string, balance: number) {
    this.emitToUser(userId, 'balance:update', { balance });
  }

  @SubscribeMessage('community:join')
  handleJoinCommunity(
    @MessageBody() data: { groupSlug?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const slug = (data?.groupSlug || 'farm-community').trim().slice(0, 64);
    void client.join(`community:${slug}`);
    return { event: 'community:joined', data: { group_slug: slug } };
  }

  @SubscribeMessage('community:leave')
  handleLeaveCommunity(
    @MessageBody() data: { groupSlug?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const slug = (data?.groupSlug || 'farm-community').trim().slice(0, 64);
    void client.leave(`community:${slug}`);
    return { event: 'community:left', data: { group_slug: slug } };
  }

  @SubscribeMessage('community:typing')
  handleCommunityTyping(
    @MessageBody() data: { groupSlug?: string; displayName?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const slug = (data?.groupSlug || 'farm-community').trim().slice(0, 64);
    client.to(`community:${slug}`).emit('community:typing', {
      group_slug: slug,
      display_name: (data?.displayName || 'A member').slice(0, 60),
    });
  }

  emitCommunityEvent(groupSlug: string, event: string, data: unknown) {
    if (!this.server) return;
    this.server.to(`community:${groupSlug}`).emit(event, data);
  }
}
