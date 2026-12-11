import { Transform, Type } from 'class-transformer';
import { IsIn, IsNumber, IsString, Matches, Min } from 'class-validator';

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class FamBridgePrepareDto {
  /** Only ALGORAND -> BASE and BASE -> ALGORAND are supported for now. */
  @Transform(upper)
  @IsIn(['ALGORAND', 'BASE'], { message: 'from must be ALGORAND or BASE' })
  from!: 'ALGORAND' | 'BASE';

  @Transform(upper)
  @IsIn(['ALGORAND', 'BASE'], { message: 'to must be ALGORAND or BASE' })
  to!: 'ALGORAND' | 'BASE';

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
  @IsIn(['ALGORAND', 'BASE'])
  chain!: 'ALGORAND' | 'BASE';

  @Transform(trim)
  @IsString()
  @Matches(/^([A-Z2-7]{52}|0x[0-9a-fA-F]{64})$/, {
    message: 'txId must be an Algorand or EVM transaction id',
  })
  txId!: string;
}
