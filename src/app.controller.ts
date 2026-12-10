import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';

/**
 * Root HTTP controller exposing the basic service liveness greeting at `/`.
 */
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  /**
   * Returns the root service greeting payload.
   *
   * @returns Plain greeting string (`'Hello World!'`).
   */
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }
}
