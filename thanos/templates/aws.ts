// CloudFormation template for a database-backed website in one product environment on AWS
// (docs/thanos-environments.md section 3): networking, RDS PostgreSQL, ECR, ECS Fargate hosting.

import { awsHttps, namesOf, type EnvironmentRecord } from '../src/record.ts';

export interface PlannedResource { kind: string; name: string; purpose: string }

/** Days of automatic backups with data protection. */
export const PROTECTED_BACKUP_DAYS = 14;

/** What HTTPS adds: a certificate and an address for the domain, and a load balancer that is the only way to the app. */
function httpsResources(env: EnvironmentRecord, p: string, tags: unknown[], guarded: boolean): Record<string, unknown> {
  return {
    Certificate: { Type: 'AWS::CertificateManager::Certificate', Properties: { DomainName: env.domain, ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: env.domain, HostedZoneId: env.hostedZone }], Tags: tags } },
    LoadBalancerSecurityGroup: { Type: 'AWS::EC2::SecurityGroup', Properties: { GroupDescription: `${p} load balancer: HTTPS from the allowed addresses`, VpcId: { Ref: 'Vpc' }, SecurityGroupIngress: (env.allowedFrom ?? []).map((CidrIp) => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp })), Tags: tags } },
    LoadBalancer: {
      Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
      DependsOn: 'VpcGatewayAttachment',
      Properties: {
        Type: 'application', Scheme: 'internet-facing', Subnets: [{ Ref: 'PublicSubnetA' }, { Ref: 'PublicSubnetB' }], SecurityGroups: [{ 'Fn::GetAtt': ['LoadBalancerSecurityGroup', 'GroupId'] }],
        LoadBalancerAttributes: [{ Key: 'deletion_protection.enabled', Value: String(guarded) }, { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' }], Tags: tags,
      },
    },
    TargetGroup: {
      Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
      Properties: {
        TargetType: 'ip', Protocol: 'HTTP', Port: { Ref: 'ContainerPort' }, VpcId: { Ref: 'Vpc' }, HealthCheckPath: { Ref: 'HealthPath' }, HealthCheckIntervalSeconds: 15, HealthyThresholdCount: 2,
        TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }], Tags: tags,
      },
    },
    // The only listener: nothing answers plain HTTP.
    HttpsListener: {
      Type: 'AWS::ElasticLoadBalancingV2::Listener',
      Properties: { LoadBalancerArn: { Ref: 'LoadBalancer' }, Protocol: 'HTTPS', Port: 443, SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06', Certificates: [{ CertificateArn: { Ref: 'Certificate' } }], DefaultActions: [{ Type: 'forward', TargetGroupArn: { Ref: 'TargetGroup' } }] },
    },
    DomainRecord: { Type: 'AWS::Route53::RecordSet', Properties: { HostedZoneId: env.hostedZone, Name: env.domain, Type: 'A', AliasTarget: { DNSName: { 'Fn::GetAtt': ['LoadBalancer', 'DNSName'] }, HostedZoneId: { 'Fn::GetAtt': ['LoadBalancer', 'CanonicalHostedZoneID'] } } } },
  };
}

/** The placeholder has to pass the load balancer's health check until the first deploy, on the app's port and path. */
const PLACEHOLDER = ['sh', '-c', 'sed -i "s/^Listen .*/Listen $PORT/" conf/httpd.conf && echo waiting > htdocs/health && exec httpd-foreground'];

/**
 * `deletable`: an environment with data protection that is about to be removed, or is only being made. Only its deletion
 * protection is off. `newBalancer`: the load balancer is only being made, so it alone is not protected yet. `roleLimit`: the
 * account's limit for roles that Thanos makes.
 */
export function awsTemplate(env: EnvironmentRecord, opts: { deletable?: boolean; newBalancer?: boolean; roleLimit?: string } = {}): Record<string, unknown> {
  const protect = env.protectData === true;
  const https = awsHttps(env);
  const p = namesOf(env).prefix;
  const tags = [{ Key: 'bcl:product', Value: env.product }, { Key: 'bcl:environment', Value: env.environment }, { Key: 'bcl:managed-by', Value: 'thanos' }];
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `BCL Fleet product ${env.product}, environment ${env.environment}: database-backed website (created by Thanos).`,
    Parameters: {
      ImageTag: { Type: 'String', Default: 'bootstrap', Description: 'Image tag in the ECR repository to run. The first apply uses a placeholder image until the first deploy.' },
      ContainerPort: { Type: 'Number', Default: 8080 },
      HealthPath: { Type: 'String', Default: '/health' },
    },
    Resources: {
      Vpc: { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.42.0.0/16', EnableDnsSupport: true, EnableDnsHostnames: true, Tags: [...tags, { Key: 'Name', Value: `${p}-vpc` }] } },
      InternetGateway: { Type: 'AWS::EC2::InternetGateway', Properties: { Tags: tags } },
      VpcGatewayAttachment: { Type: 'AWS::EC2::VPCGatewayAttachment', Properties: { VpcId: { Ref: 'Vpc' }, InternetGatewayId: { Ref: 'InternetGateway' } } },
      PublicSubnetA: { Type: 'AWS::EC2::Subnet', Properties: { VpcId: { Ref: 'Vpc' }, CidrBlock: '10.42.0.0/24', AvailabilityZone: { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] }, MapPublicIpOnLaunch: true, Tags: tags } },
      PublicSubnetB: { Type: 'AWS::EC2::Subnet', Properties: { VpcId: { Ref: 'Vpc' }, CidrBlock: '10.42.1.0/24', AvailabilityZone: { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] }, MapPublicIpOnLaunch: true, Tags: tags } },
      PublicRouteTable: { Type: 'AWS::EC2::RouteTable', Properties: { VpcId: { Ref: 'Vpc' }, Tags: tags } },
      PublicRoute: { Type: 'AWS::EC2::Route', DependsOn: 'VpcGatewayAttachment', Properties: { RouteTableId: { Ref: 'PublicRouteTable' }, DestinationCidrBlock: '0.0.0.0/0', GatewayId: { Ref: 'InternetGateway' } } },
      SubnetARoute: { Type: 'AWS::EC2::SubnetRouteTableAssociation', Properties: { SubnetId: { Ref: 'PublicSubnetA' }, RouteTableId: { Ref: 'PublicRouteTable' } } },
      SubnetBRoute: { Type: 'AWS::EC2::SubnetRouteTableAssociation', Properties: { SubnetId: { Ref: 'PublicSubnetB' }, RouteTableId: { Ref: 'PublicRouteTable' } } },
      // The description stays as it was: AWS replaces a security group whose description changes.
      AppSecurityGroup: { Type: 'AWS::EC2::SecurityGroup', Properties: { GroupDescription: `${p} app: HTTP from the internet`, VpcId: { Ref: 'Vpc' }, SecurityGroupIngress: (https ? [{ SourceSecurityGroupId: { 'Fn::GetAtt': ['LoadBalancerSecurityGroup', 'GroupId'] } }] : (env.allowedFrom ?? []).map((CidrIp) => ({ CidrIp }))).map((from) => ({ IpProtocol: 'tcp', FromPort: { Ref: 'ContainerPort' }, ToPort: { Ref: 'ContainerPort' }, ...from })), Tags: tags } },
      DbSecurityGroup: { Type: 'AWS::EC2::SecurityGroup', Properties: { GroupDescription: `${p} database: PostgreSQL only from the app`, VpcId: { Ref: 'Vpc' }, SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: { Ref: 'AppSecurityGroup' } }], Tags: tags } },
      DbSubnetGroup: { Type: 'AWS::RDS::DBSubnetGroup', Properties: { DBSubnetGroupDescription: `${p} database subnets`, SubnetIds: [{ Ref: 'PublicSubnetA' }, { Ref: 'PublicSubnetB' }], Tags: tags } },
      Database: {
        Type: 'AWS::RDS::DBInstance',
        DeletionPolicy: protect ? 'Snapshot' : 'Delete',
        ...(protect ? { UpdateReplacePolicy: 'Snapshot' } : {}),
        Properties: {
          DBInstanceIdentifier: `${p}-db`, Engine: 'postgres', DBInstanceClass: 'db.t4g.micro', AllocatedStorage: '20', StorageType: 'gp3', StorageEncrypted: true,
          MasterUsername: 'app',
          MasterUserPassword: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'DbSecret' }, ':SecretString:password}}']] },
          DBName: 'app', PubliclyAccessible: false, DBSubnetGroupName: { Ref: 'DbSubnetGroup' }, VPCSecurityGroups: [{ Ref: 'DbSecurityGroup' }],
          BackupRetentionPeriod: protect ? PROTECTED_BACKUP_DAYS : 1, DeletionProtection: protect && !opts.deletable, Tags: tags,
        },
      },
      DbSecret: { Type: 'AWS::SecretsManager::Secret', Properties: { Name: `${p}/db`, GenerateSecretString: { SecretStringTemplate: '{"username":"app"}', GenerateStringKey: 'password', PasswordLength: 30, ExcludePunctuation: true }, Tags: tags } },
      ImageRepository: { Type: 'AWS::ECR::Repository', Properties: { RepositoryName: p, EmptyOnDelete: true, ImageScanningConfiguration: { ScanOnPush: true }, Tags: tags } },
      Cluster: { Type: 'AWS::ECS::Cluster', Properties: { ClusterName: p, Tags: tags } },
      LogGroup: { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: `/bcl/${p}`, RetentionInDays: 14 } },
      TaskExecutionRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'ecs-tasks.amazonaws.com' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': env.account }, ArnLike: { 'aws:SourceArn': `arn:aws:ecs:${env.region}:${env.account}:*` } } }] },
          ManagedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy'],
          ...(opts.roleLimit ? { PermissionsBoundary: opts.roleLimit } : {}),
          Policies: [{ PolicyName: 'read-db-secret', PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: { Ref: 'DbSecret' } }] } }],
          Tags: tags,
        },
      },
      TaskDefinition: {
        Type: 'AWS::ECS::TaskDefinition',
        // AWS lets nobody remove only his own ones, so where Thanos is limited the old ones stay. They cost nothing and hold no secret.
        ...(opts.roleLimit ? { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' } : {}),
        Properties: {
          Family: p, Cpu: '256', Memory: '512', NetworkMode: 'awsvpc', RequiresCompatibilities: ['FARGATE'], ExecutionRoleArn: { 'Fn::GetAtt': ['TaskExecutionRole', 'Arn'] },
          ContainerDefinitions: [{
            Name: 'app',
            Image: { 'Fn::If': ['Bootstrap', 'public.ecr.aws/docker/library/httpd:2.4', { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['ImageRepository', 'RepositoryUri'] }, ':', { Ref: 'ImageTag' }]] }] },
            ...(https ? { Command: { 'Fn::If': ['Bootstrap', PLACEHOLDER, { Ref: 'AWS::NoValue' }] } } : {}),
            PortMappings: [{ ContainerPort: { Ref: 'ContainerPort' } }],
            Environment: [
              { Name: 'PORT', Value: { 'Fn::Sub': '${ContainerPort}' } },
              { Name: 'DB_HOST', Value: { 'Fn::GetAtt': ['Database', 'Endpoint.Address'] } },
              { Name: 'DB_PORT', Value: { 'Fn::GetAtt': ['Database', 'Endpoint.Port'] } },
              { Name: 'DB_NAME', Value: 'app' },
              { Name: 'DB_USER', Value: 'app' },
            ],
            Secrets: [{ Name: 'DB_PASSWORD', ValueFrom: { 'Fn::Join': ['', [{ Ref: 'DbSecret' }, ':password::']] } }],
            LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-group': { Ref: 'LogGroup' }, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': 'app' } },
          }],
          Tags: tags,
        },
      },
      Service: {
        Type: 'AWS::ECS::Service',
        DependsOn: https ? ['Database', 'HttpsListener'] : 'Database',
        Properties: {
          ServiceName: p, Cluster: { Ref: 'Cluster' }, TaskDefinition: { Ref: 'TaskDefinition' }, DesiredCount: 1, LaunchType: 'FARGATE',
          NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'ENABLED', Subnets: [{ Ref: 'PublicSubnetA' }, { Ref: 'PublicSubnetB' }], SecurityGroups: [{ Ref: 'AppSecurityGroup' }] } },
          ...(https ? { LoadBalancers: [{ ContainerName: 'app', ContainerPort: { Ref: 'ContainerPort' }, TargetGroupArn: { Ref: 'TargetGroup' } }], HealthCheckGracePeriodSeconds: 120 } : {}),
          Tags: tags,
        },
      },
      ...(https ? httpsResources(env, p, tags, protect && !opts.deletable && !opts.newBalancer) : {}),
      StateBucket: {
        Type: 'AWS::S3::Bucket',
        DeletionPolicy: 'Delete',
        Properties: {
          BucketName: `${p}-fleet-state`,
          PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
          // Output of builds of repository code; the deploy job reads it once, right after the build.
          LifecycleConfiguration: { Rules: [{ Id: 'untrusted-builds', Status: 'Enabled', Prefix: 'untrusted-builds/', ExpirationInDays: 7 }] },
          BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
          Tags: tags,
        },
      },
    },
    Conditions: { Bootstrap: { 'Fn::Equals': [{ Ref: 'ImageTag' }, 'bootstrap'] } },
    Outputs: {
      StateBucketName: { Value: { Ref: 'StateBucket' } },
      ImageRepositoryUri: { Value: { 'Fn::GetAtt': ['ImageRepository', 'RepositoryUri'] } },
      ClusterName: { Value: { Ref: 'Cluster' } },
      ServiceName: { Value: { Ref: 'Service' } },
      DatabaseEndpoint: { Value: { 'Fn::GetAtt': ['Database', 'Endpoint.Address'] } },
      DatabaseSecretName: { Value: { Ref: 'DbSecret' } },
      ...(https ? { Url: { Value: `https://${env.domain}/` }, Domain: { Value: env.domain }, HostedZone: { Value: env.hostedZone } } : {}),
    },
  };
}

export function awsPlannedResources(env: EnvironmentRecord): PlannedResource[] {
  const t = awsTemplate(env);
  const purpose: Record<string, string> = {
    'AWS::EC2::VPC': 'networking: VPC', 'AWS::EC2::InternetGateway': 'networking: internet gateway', 'AWS::EC2::VPCGatewayAttachment': 'networking',
    'AWS::EC2::Subnet': 'networking: public subnet', 'AWS::EC2::RouteTable': 'networking: route table', 'AWS::EC2::Route': 'networking: internet route',
    'AWS::EC2::SubnetRouteTableAssociation': 'networking', 'AWS::EC2::SecurityGroup': 'networking: security group',
    'AWS::RDS::DBSubnetGroup': 'database: subnet group', 'AWS::RDS::DBInstance': 'database: PostgreSQL', 'AWS::SecretsManager::Secret': 'database: generated password',
    'AWS::ECR::Repository': 'image store', 'AWS::ECS::Cluster': 'hosting: cluster', 'AWS::Logs::LogGroup': 'hosting: logs',
    'AWS::IAM::Role': 'hosting: task execution role', 'AWS::S3::Bucket': 'deploy records: fleet state bucket for CI/CD', 'AWS::ECS::TaskDefinition': 'hosting: task definition', 'AWS::ECS::Service': 'hosting: service',
    'AWS::CertificateManager::Certificate': 'HTTPS: certificate', 'AWS::ElasticLoadBalancingV2::LoadBalancer': 'HTTPS: load balancer', 'AWS::ElasticLoadBalancingV2::TargetGroup': 'HTTPS: load balancer', 'AWS::ElasticLoadBalancingV2::Listener': 'HTTPS: the only way in', 'AWS::Route53::RecordSet': 'HTTPS: domain name',
  };
  return Object.entries(t.Resources as Record<string, { Type: string }>).map(([name, r]) => ({ kind: r.Type, name, purpose: purpose[r.Type] ?? '' }));
}
