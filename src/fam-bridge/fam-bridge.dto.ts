import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { FAM_PEER_KEYS, FamPeerKey } from './fam-bridge.config';

export type FamChainKey = 'ALGORAND' | FamPeerKey;
export const FAM_CHAIN_KEYS: FamChainKey[] = ['ALGORAND', ...FAM_PEER_KEYS];

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class FamBridgePrepareDto {
  /** ALGORAND or any live EVM chain (see GET /fam-bridge/status). */
  @Transform(upper)
  @IsIn(FAM_CHAIN_KEYS, { message: 'from must be a supported chain' })
  from!: FamChainKey;

  @Transform(upper)
  @IsIn(FAM_CHAIN_KEYS, { message: 'to must be a supported chain' })
  to!: FamChainKey;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  amount!: number;

  /** Sender wallet on the source chain (Pera Algorand address or 0x address). */
  @Transform(trim)
  @IsString()
  @Matches(/^([A-Z2-7]{58}|0x[0-9a-fA-F]{40})$/, {
    message: 'sender must be an Algorand or 0x address',
  })
  sender!: string;

  /** Receiver wallet on the destination chain. */
  @Transform(trim)
  @IsString()
  @Matches(/^([A-Z2-7]{58}|0x[0-9a-fA-F]{40})$/, {
    message: 'recipient must be an Algorand or 0x address',
  })
  recipient!: string;
}

export class FamBridgeTrackDto {
  @Transform(upper)
  @IsIn(FAM_CHAIN_KEYS, { message: 'chain must be a supported chain' })
  chain!: FamChainKey;

  @Transform(trim)
  @IsString()
  @Matches(/^([A-Z2-7]{52}|0x[0-9a-fA-F]{64})$/, {
    message: 'txId must be an Algorand or EVM transaction id',
  })
  txId!: string;
}

export class FamBridgeSendDto {
  @Transform(upper)
  @IsIn(FAM_PEER_KEYS, { message: 'to must be a live EVM chain' })
  to!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  amount!: number;

  @Transform(trim)
  @IsString()
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'recipient must be a 0x address' })
  recipient!: string;

  /** Same as the Idempotency-Key header (for clients that cannot set headers). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  idempotency_key?: string;
}

export class FamBridgeRegisterDto {
  @Transform(upper)
  @IsIn(FAM_PEER_KEYS, { message: 'chain must be a live EVM chain' })
  chain!: string;

  @Transform(trim)
  @IsString()
  @Matches(/^0x[0-9a-fA-F]{64}$/, {
    message: 'tx_hash must be an EVM transaction hash',
  })
  tx_hash!: string;
}

export class FamBridgeWalletCallsDto {
  @Transform(upper)
  @IsIn(FAM_PEER_KEYS, { message: 'from must be a live EVM chain' })
  from!: string;

  @Transform(upper)
  @IsIn(FAM_CHAIN_KEYS, { message: 'to must be a supported chain' })
  to!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  amount!: number;

  @Transform(trim)
  @IsString()
  @Matches(/^([A-Z2-7]{58}|0x[0-9a-fA-F]{40})$/, {
    message: 'recipient must be an Algorand or 0x address',
  })
  recipient!: string;
}
