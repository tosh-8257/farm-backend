import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export class OnchainQuoteDto {
  @Transform(upper)
  @IsIn(['ALGO', 'FARM', 'USDC'], {
    message: 'asset must be ALGO, FARM or USDC',
  })
  asset!: 'ALGO' | 'FARM' | 'USDC';

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @MaxLength(64)
  address?: string;
}

export class OnchainWithdrawDto {
  @Transform(upper)
  @IsIn(['ALGO', 'FARM', 'USDC'], {
    message: 'asset must be ALGO, FARM or USDC',
  })
  asset!: 'ALGO' | 'FARM' | 'USDC';

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z2-7]{58}$/, { message: 'address must be an Algorand address' })
  address!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_\-:.]{8,160}$/, {
    message: 'idempotency_key must be 8-160 letters, digits, - _ : .',
  })
  idempotency_key?: string;

  @ValidateIf((o: OnchainWithdrawDto) => o.biometric_auth !== true)
  @IsString()
  @Matches(/^\d{4,6}$/, { message: 'pin must be 4-6 digits' })
  pin?: string;

  @IsOptional() @IsBoolean() biometric_auth?: boolean;

  @IsOptional() @IsString() @MaxLength(512) device_fingerprint?: string;
}

export class OnchainCancelDto {
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
