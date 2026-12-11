import type { PostEntryDto } from './bi-ledger.service';
import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { BiLedgerService } from './bi-ledger.service';

type U = { id: string };
const isBiz = (v?: string) => v === 'true' || v === '1';

@ApiTags('Business Intelligence - Books')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'business-intelligence/books', version: '1' })
export class BiLedgerController {
  constructor(private readonly books: BiLedgerService) {}

  @Get('accounts')
  async accounts(@CurrentUser() u: U, @Query('business') b?: string) {
    return {
      data: await this.books.chart(
        await this.books.scope(u.id, isBiz(b), false),
      ),
    };
  }

  @Post('accounts')
  async addAccount(
    @CurrentUser() u: U,
    @Body() body: { code: string; name: string; type: string },
    @Query('business') b?: string,
  ) {
    return this.books.addAccount(
      await this.books.scope(u.id, isBiz(b), true),
      body,
    );
  }

  @Post('entries')
  async post(
    @CurrentUser() u: U,
    @Body() body: Record<string, unknown>,
    @Query('business') b?: string,
  ) {
    return this.books.post(
      await this.books.scope(u.id, isBiz(b), true),
      u.id,
      body as unknown as PostEntryDto,
    );
  }

  @Get('entries')
  async entries(
    @CurrentUser() u: U,
    @Query('business') b?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.books.entries(
      await this.books.scope(u.id, isBiz(b), false),
      from,
      to,
    );
  }

  @Get('balance-sheet')
  async bs(
    @CurrentUser() u: U,
    @Query('business') b?: string,
    @Query('as_of') asOf?: string,
  ) {
    return this.books.balanceSheet(
      await this.books.scope(u.id, isBiz(b), false),
      asOf,
    );
  }

  @Get('cash-flow')
  async cf(
    @CurrentUser() u: U,
    @Query('business') b?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.books.cashFlow(
      await this.books.scope(u.id, isBiz(b), false),
      from,
      to,
    );
  }

  /** Posts completed FΛЯM sales into the books (idempotent). */
  @Post('sync')
  async sync(@CurrentUser() u: U, @Query('business') b?: string) {
    return this.books.syncIncome(
      await this.books.scope(u.id, isBiz(b), false),
      u.id,
    );
  }

  @Get('receivables')
  async ar(@CurrentUser() u: U, @Query('business') b?: string) {
    return this.books.receivables(
      await this.books.scope(u.id, isBiz(b), false),
      '1100',
    );
  }

  @Get('payables')
  async ap(@CurrentUser() u: U, @Query('business') b?: string) {
    return this.books.receivables(
      await this.books.scope(u.id, isBiz(b), false),
      '2000',
    );
  }

  @Get('tax-summary')
  async tax(
    @CurrentUser() u: U,
    @Query('business') b?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.books.tax(
      await this.books.scope(u.id, isBiz(b), false),
      from,
      to,
    );
  }

  @Get('monthly')
  async monthly(@CurrentUser() u: U, @Query('business') b?: string) {
    return this.books.monthly(await this.books.scope(u.id, isBiz(b), false));
  }

  @Get('export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="farm-books.csv"')
  async csv(
    @CurrentUser() u: U,
    @Query('business') b?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.books.csv(
      await this.books.scope(u.id, isBiz(b), false),
      from,
      to,
    );
  }
}
