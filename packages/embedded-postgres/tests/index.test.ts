import { it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import EmbeddedPostgres from '../src/index.js';
import { PostgresOptions } from '../src/types.js';

const DB_NAME = 'embedded-pg-test-db';
const DB_PATH = path.join(__dirname, 'data', 'db');

const DEFAULT_SETTINGS: Partial<PostgresOptions> = {
    port: 5433,
    databaseDir: DB_PATH,
};

let pg: EmbeddedPostgres | undefined;

beforeEach(async () => {
    // Reset the client
    pg = undefined;

    //
});

afterEach(async () => {
    // Stop client
    await pg?.stop();
    
    // Remove all cluster files
    await fs.rm(path.join(DB_PATH), { recursive: true, force: true });
});

/**
 * Load the real platform package so the tests exercise the same hydrator and
 * manifest that embedded-postgres uses at runtime.
 */
async function getPlatformPackage() {
    const { postgres } = await import('../src/binary.js').then((module) => module.default());
    const packageRoot = path.resolve(path.dirname(postgres), '..', '..');
    const hydrateScript = path.join(packageRoot, 'scripts', 'hydrate-symlinks.js');
    const { hydrateSymlinks, symlinkFile } = await import(pathToFileURL(hydrateScript).href);

    return { hydrateSymlinks, symlinkFile };
}

/**
 * Delete one real symlink from the platform package. The caller must restore it
 * with hydrateSymlinks() when the test is done. Returns undefined when the
 * platform package has no symlinks (e.g. the Windows and macOS binaries ship
 * regular copies of their libraries instead of symlinks).
 */
async function removeFirstSymlink(symlinkFile: string) {
    const symlinks = JSON.parse(await fs.readFile(symlinkFile, 'utf-8')) as { target: string }[];
    const packageRoot = path.resolve(path.dirname(symlinkFile), '..');
    const target = symlinks[0]?.target;

    if (!target) {
        return undefined;
    }

    const targetPath = path.resolve(packageRoot, target);
    await fs.rm(targetPath, { force: true });

    return { target, targetPath };
}

it('should be able to initialise a cluster', async () => {
    // Initialise and stop a basic cluster
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();

    // Check that the database files have been created
    const stat = await fs.stat(
        path.join(DB_PATH, 'pg_hba.conf')
    );
    expect(stat.isFile()).toBe(true);
});

it('should be able to start and stop a cluster', async () => {
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();

    await pg.start();
});

it('should be able to stop a cluster that failed to start', async () => {
    pg = new EmbeddedPostgres({
        ...DEFAULT_SETTINGS,
        persistent: false,
        postgresFlags: ['-c', 'not_a_setting=1'],
    });
    await pg.initialise();

    const hasStarted = await pg.start().then(() => true, () => false);
    expect(hasStarted).toBe(false);

    // The process is already gone, but stop() should still clean up
    await pg.stop();
    await expect(fs.stat(DB_PATH)).rejects.toThrow('ENOENT');
}, 30_000);

// it('should throw an error if the cluster is attempted to be started without initialising', async () => {
//     pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
//     try {
//         await pg.start();
//     } catch (e) {
//         expect(e instanceof Error).toBe(true);
//         expect((e as Error).message).toBe('Cannot start cluster if it has not been initialised first.');
//     }
// });

it('should allow the creation of pg clients', async () => {
    // Initialise and start a basic cluster
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();
    await pg.start();

    // Create and connect a database client
    const client = pg.getPgClient();
    await client.connect();

    // Check if it can query the database
    const result = await client.query('SELECT datname FROM pg_database;');
    expect(result.rows.map((r) => r.datname)).toContain('postgres');
});

it('should allow creating databases', async () => {
    // Initialise and start a basic cluster
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();
    await pg.start();

    // Create the database
    await pg.createDatabase(DB_NAME);

    // Connect the client
    const client = pg.getPgClient();
    await client.connect();

    // Retrieve database names and check whether the database has been created
    const result = await client.query('SELECT datname FROM pg_database;');
    expect(result.rows.map((r) => r.datname)).toContain(DB_NAME);
});

it('should allow deleting databases', async () => {
    // Initialise and start a basic cluster
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();
    await pg.start();

    // Create the database
    await pg.createDatabase(DB_NAME);

    // Connect the client
    const client = pg.getPgClient();
    await client.connect();

    // Retrieve database names and check whether the database has been created
    let result = await client.query('SELECT datname FROM pg_database;');
    expect(result.rows.map((r) => r.datname)).toContain(DB_NAME);

    // Delete the database
    await pg.dropDatabase(DB_NAME);
    result = await client.query('SELECT datname FROM pg_database;');
    expect(result.rows.map((r) => r.datname)).not.toContain(DB_NAME);
});

it('should automatically remove files when persistent is set to false', async () => {
    // Initialise and start a basic cluster
    pg = new EmbeddedPostgres({ ...DEFAULT_SETTINGS, persistent: false });
    await pg.initialise();
    await pg.start();
    
    // Check that the database files have been created
    const stat = await fs.stat(
        path.join(DB_PATH, 'pg_hba.conf')
    );
    expect(stat.isFile()).toBe(true);

    // Auto-delete the database by stopping the cluster
    await pg.stop();

    // Check that the database files have been deleted
    await expect(fs.stat(path.join(DB_PATH, 'pg_hba.conf')))
        .rejects
        .toThrow();
});

it('should ensure binary files have correct permissions', async () => {
    // r-xr-xr-x permissions (365 in decimal, 0o555 in octal)
    const expectedPermissions = 0b101101101;
    
    // Initialize postgres (which will call ensureBinIsExecutable on binaries)
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();
    
    // Check postgres binary has correct permissions
    const { postgres } = await import('../src/binary.js').then(m => m.default());
    const postgresStat = await fs.stat(postgres);
    
    // Should have all execute bits set
    expect((postgresStat.mode & expectedPermissions)).toBe(expectedPermissions);
    
    // Re-run initialization to verify permissions remain correct
    await fs.rm(path.join(DB_PATH), { recursive: true, force: true });
    pg = new EmbeddedPostgres(DEFAULT_SETTINGS);
    await pg.initialise();
    
    const afterFixStat = await fs.stat(postgres);
    // Permissions should still be correct
    expect((afterFixStat.mode & expectedPermissions)).toBe(expectedPermissions);
});

it('should preserve a custom process.exitCode when the process exits (gracefulShutdown does not force exit 0)', async () => {
    const scriptPath = new URL('./helpers/exit-code-test.mjs', import.meta.url).pathname;

    await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        child.on('exit', (code) => {
            try {
                expect(code).toBe(42);
            } catch (e) {
                reject(e);
                return;
            }
            resolve();
        });

        child.on('error', reject);
    });
});

it('should throw when symlinks are missing and autoRehydrateSymlinks is false', async (context) => {
    const { hydrateSymlinks, symlinkFile } = await getPlatformPackage();
    const symlink = await removeFirstSymlink(symlinkFile);

    if (!symlink) {
        return context.skip('Platform package has no symlinks to remove');
    }

    const { target, targetPath } = symlink;

    try {
        pg = new EmbeddedPostgres({
            ...DEFAULT_SETTINGS,
            autoRehydrateSymlinks: false,
        });

        // Without auto-rehydration, initialise() should fail before spawning Postgres.
        await expect(pg.initialise())
            .rejects
            .toThrow(`Missing symlink "${target}"`);

        // The symlink should still be missing.
        await expect(fs.access(targetPath)).rejects.toThrow();
    } finally {
        // Always restore the symlink, even when the assertion fails.
        await hydrateSymlinks();
    }
});

it('should recreate missing symlinks when autoRehydrateSymlinks is true', async (context) => {
    const { hydrateSymlinks, symlinkFile } = await getPlatformPackage();
    const symlink = await removeFirstSymlink(symlinkFile);

    if (!symlink) {
        return context.skip('Platform package has no symlinks to remove');
    }

    const { targetPath } = symlink;

    try {
        pg = new EmbeddedPostgres({
            ...DEFAULT_SETTINGS,
            autoRehydrateSymlinks: true,
        });

        // With auto-rehydration enabled, initialise() should recreate the symlink and continue.
        await pg.initialise();

        // The symlink should be back.
        await expect(fs.access(targetPath)).resolves.toBeUndefined();
    } finally {
        // Always restore the symlink, even when the assertion fails.
        await hydrateSymlinks();
    }
});