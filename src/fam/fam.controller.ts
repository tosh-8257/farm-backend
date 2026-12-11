import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { FamWalletService } from './fam-wallet.service';

@ApiTags('FAM')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'fam', version: '1' })
export class FamController {
  constructor(private readonly svc: FamWalletService) {}

  @Get()
  mine(@CurrentUser() u: { id: string }) {
    return this.svc.mine(u.id);
  }

  @Post('opt-in')
  optIn(@CurrentUser() u: { id: string }) {
    return this.svc.optIn(u.id);
  }
}
