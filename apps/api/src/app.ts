import 'reflect-metadata';

import type { Health } from '@decoyline/contracts';
import { Controller, Get, Module } from '@nestjs/common';
import type { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

@Controller()
class HealthController {
  @Get('healthz')
  health(): Health {
    return { status: 'ok' };
  }
}

@Module({ controllers: [HealthController] })
class ApiModule {}

// Nest's own logger would print errors as they are; ours removes values first (tech spec §3).
const options: Pick<NestApplicationOptions, 'logger' | 'abortOnError'> = {
  logger: false,
  abortOnError: false,
};

/** The endpoints of LLD 6 come with M6; until then the process only says that it is alive. */
export async function createApi(): Promise<NestFastifyApplication> {
  return NestFactory.create<NestFastifyApplication>(ApiModule, new FastifyAdapter(), options);
}
