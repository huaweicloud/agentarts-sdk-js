/**
 * Network-config wire cleaning, mirroring Python's `_serialize_without_empty_vpc_config`.
 *
 * The init template writes `vpc_config: {vpc_id: null, subnet_id: null, security_group_id: []}`;
 * sending that block makes the service reject the runtime with `子网ID不能为空`.
 */

import { describe, expect, it } from 'vitest';

import { NetworkConfig } from 'agentarts-sdk/toolkit/utils/runtime/config';

describe('NetworkConfig.toDict', () => {
  it('drops an unconfigured vpc_config but keeps network_mode', () => {
    const config = new NetworkConfig({
      networkMode: 'PUBLIC',
      vpcConfig: { vpcId: null, subnetId: null, securityGroupId: [] },
    } as any);

    expect(config.toDict()).toEqual({ network_mode: 'PUBLIC' });
  });

  it('drops vpc_config when only one id is set', () => {
    const config = new NetworkConfig({
      networkMode: 'PUBLIC',
      vpcConfig: { vpcId: 'vpc-1', subnetId: null, securityGroupId: [] },
    } as any);

    expect(config.toDict()).toEqual({ network_mode: 'PUBLIC' });
  });

  it('keeps a fully configured vpc_config and drops its empty values', () => {
    const config = new NetworkConfig({
      networkMode: 'VPC',
      vpcConfig: { vpcId: 'vpc-1', subnetId: 'subnet-1', securityGroupId: [] },
    } as any);

    const dict = config.toDict();
    expect(dict['network_mode']).toBe('VPC');
    expect(dict['vpc_config']).toEqual({ vpc_id: 'vpc-1', subnet_id: 'subnet-1' });
  });

  it('keeps configured security groups while dropping other empty values', () => {
    const config = new NetworkConfig({
      networkMode: 'VPC',
      vpcConfig: { vpcId: 'vpc-1', subnetId: 'subnet-1', securityGroupId: ['sg-1'] },
    } as any);

    expect(config.toDict()['vpc_config']).toEqual({
      vpc_id: 'vpc-1',
      subnet_id: 'subnet-1',
      security_group_id: ['sg-1'],
    });
  });
});
