import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { TransactionService } from './transaction.service.js';
import { CheckoutDto } from './dto/transaction.dto.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';

@ApiTags('transactions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('transactions')
export class TransactionController {
  constructor(private readonly transactionService: TransactionService) {}

  @Post('checkout')
  checkout(@Body() dto: CheckoutDto, @CurrentUser() user: any) {
    return this.transactionService.checkout(user.userId, user.tenantId, dto);
  }

  @Get()
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'startDate', required: false })
  @ApiQuery({ name: 'endDate', required: false })
  findAll(
    @CurrentUser() user: any,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.transactionService.findAll(user.tenantId, page, limit, startDate, endDate);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.transactionService.findOne(id, user.tenantId);
  }

  @Patch(':id/refund')
  @Roles('OWNER', 'SUPER_ADMIN', 'CASHIER')
  refund(@Param('id') id: string, @CurrentUser() user: any) {
    return this.transactionService.refund(id, user.tenantId);
  }

  @Delete(':id')
  @Roles('OWNER')
  delete(@Param('id') id: string, @CurrentUser() user: any) {
    return this.transactionService.delete(id, user.tenantId);
  }
}
