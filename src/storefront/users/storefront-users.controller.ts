import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Public } from 'src/common/decorators/public.decorator';
import { JwtAuthGuard } from 'src/auth/jwt-auth.guard';
import { StorefrontAuthGuard } from '../auth/storefront-auth.guards';
import { StorefrontRequest } from '../auth/storefront-request.interface';
import { StorefrontUsersService } from './storefront-users.service';

/**
 * Access:
 *  - `me` routes: the signed-in storefront customer, acting on themselves only.
 *  - everything else (list, create, update/block/delete ANY customer) is staff
 *    administration and needs the admin panel's JWT. These used to accept any
 *    customer token, which let a shopper read every customer's details, reset
 *    another customer's password or give themselves the admin role.
 */
@Public()
@Controller('api/v1/users')
export class StorefrontUsersController {
  constructor(private readonly usersService: StorefrontUsersService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  async list(@Query() query: any) {
    const result = await this.usersService.list(query);
    return { success: true, data: result.users, meta: result.meta };
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  async create(@Body() body: any) {
    const data = await this.usersService.createUser(body);
    return { success: true, message: 'User created successfully', data };
  }

  @Get('me')
  @UseGuards(StorefrontAuthGuard)
  async me(@Req() req: StorefrontRequest) {
    const data = await this.usersService.getProfile(req.user.userId);
    return { success: true, message: 'Profile fetched successfully', data };
  }

  @Patch('me/update')
  @UseGuards(StorefrontAuthGuard)
  async update(@Req() req: StorefrontRequest, @Body() body: any) {
    const data = await this.usersService.updateProfile(req.user.userId, body);
    return { success: true, message: 'User updated successfully', data };
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard)
  async updateStatus(@Param('id') id: string, @Body() body: any) {
    const data = await this.usersService.updateAccountStatus(id, body.status);
    return { success: true, message: 'Account disabled successfully', data };
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  async updateUser(@Param('id') id: string, @Body() body: any) {
    const data = await this.usersService.updateUser(id, body);
    return { success: true, message: 'User updated successfully', data };
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  async delete(@Param('id') id: string) {
    const data = await this.usersService.deleteUser(id);
    return { success: true, message: 'User deleted successfully', data };
  }
}
