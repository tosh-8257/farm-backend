import {
  AdminCommerceOpsController,
  DropshipPreviewController,
} from './commerce-extras.controller';
import { CommerceExtrasService } from './commerce-extras.service';
import { Module } from '@nestjs/common';
import { AdminCommerceMonitorController } from './admin-commerce-monitor.controller';
import { AuditModule } from '../common/audit/audit.module';
import { PayoutModule } from '../payouts/payout.module';
import { EscrowModule } from './escrow.module';
import { EcosystemOpsService } from './ecosystem-ops.service';
import { SupplierTimeoutService } from './supplier-timeout.service';
import {
  AdminOpsController,
  CargoOpsController,
  PartnerOpsController,
  SellerOpsController,
  SupplierOpsController,
} from './ecosystem-ops.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuthModule } from '../auth/auth.module';
import { CommerceService } from './commerce.service';
import { BusinessOpsModule } from '../business-ops/business-ops.module';
import { ExternalStoresService } from './external-stores.service';
import {
  ExternalStoresController,
  StoreIntegrationsController,
} from './external-stores.controller';
import { ShopifyClient } from './stores/shopify.client';
import { WooCommerceClient } from './stores/woocommerce.client';
import { CurrencyModule } from '../currency/currency.module';
import {
  CommerceAiController,
  SettlementController,
} from './settlement.controller';
import { SettlementService } from './settlement.service';
import {
  AdminSuppliersController,
  MerchantDropshipController,
  SupplierController,
} from './commerce.controller';
import { CatalogueService } from './catalogue.service';
import {
  MerchantCatalogueController,
  SupplierCatalogueController,
} from './catalogue.controller';
import { OrderCasesService } from './order-cases.service';
import {
  MerchantOrderCasesController,
  SupplierOrdersController,
} from './order-cases.controller';

@Module({
  imports: [
    AuditModule,
    AuthModule,
    BusinessOpsModule,
    PayoutModule,
    NotificationsModule,
    EscrowModule,
    CurrencyModule,
  ],
  controllers: [
    DropshipPreviewController,
    AdminCommerceOpsController,
    AdminCommerceMonitorController,
    SupplierController,
    MerchantDropshipController,
    AdminSuppliersController,
    ExternalStoresController,
    StoreIntegrationsController,
    CommerceAiController,
    SettlementController,
    SupplierCatalogueController,
    MerchantCatalogueController,
    MerchantOrderCasesController,
    SupplierOrdersController,
    CargoOpsController,
    PartnerOpsController,
    AdminOpsController,
    SellerOpsController,
    SupplierOpsController,
  ],
  providers: [
    CommerceExtrasService,
    CommerceService,
    ExternalStoresService,
    ShopifyClient,
    WooCommerceClient,
    SettlementService,
    CatalogueService,
    OrderCasesService,
    EcosystemOpsService,
    SupplierTimeoutService,
  ],
  exports: [CommerceService, ExternalStoresService, SettlementService],
})
export class CommerceModule {}
