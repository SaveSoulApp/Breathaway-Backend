import { Injectable } from '@nestjs/common';

/**
 * Minimal root service providing the default application greeting string.
 */
@Injectable()
export class AppService {
  /**
   * Returns the root welcome message.
   *
   * @returns Plain greeting string.
   */
  getHello(): string {
    return 'Hello World!';
  }
}
