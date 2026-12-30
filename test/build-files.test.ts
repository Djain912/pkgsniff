import { describe, expect, it } from 'vitest';
import type { GuardResult } from '../src/guard.js';
import {
  addedArtifacts,
  buildFileKind,
  catalogArtifacts,
  gradleArtifacts,
  pomArtifacts,
} from '../src/hook/build-files.js';
import { artifactsAdded, decideEdit, privateGroups, type EditEvent } from '../src/hook/edits.js';
import { mightInstall } from '../src/hook/prefilter.js';
import type { PackageRequest } from '../src/types.js';

const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.3.0</version>
  </parent>
  <groupId>com.acme</groupId>
  <artifactId>shop</artifactId>
  <properties>
    <guava.version>33.0.0-jre</guava.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>software.amazon.awssdk</groupId>
        <artifactId>bom</artifactId>
        <version>2.25.0</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>com.google.guava</groupId>
      <artifactId>guava</artifactId>
      <version>\${guava.version}</version>
      <exclusions>
        <exclusion>
          <groupId>com.google.code.findbugs</groupId>
          <artifactId>jsr305</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
    <!-- <dependency><groupId>commented.out</groupId><artifactId>nope</artifactId></dependency> -->
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>shop-core</artifactId>
      <version>\${project.version}</version>
    </dependency>
    <dependency>
      <groupId>com.oracle</groupId>
      <artifactId>ojdbc</artifactId>
      <scope>system</scope>
      <systemPath>\${basedir}/lib/ojdbc.jar</systemPath>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.2.5</version>
        <dependencies>
          <dependency><groupId>inside.plugin</groupId><artifactId>dep</artifactId></dependency>
        </dependencies>
        <configuration><groupId>not.an</groupId><artifactId>artifact</artifactId></configuration>
      </plugin>
    </plugins>
  </build>
</project>
`;

describe('pom.xml', () => {
  it('finds dependencies, BOMs, the parent and plugins, with properties filled in', () => {
    const { artifacts, ownGroup } = pomArtifacts(POM);
    expect(ownGroup).toBe('com.acme');
    expect(artifacts).toEqual([
      { group: 'org.springframework.boot', artifact: 'spring-boot-starter-parent', version: '3.3.0' },
      { group: 'software.amazon.awssdk', artifact: 'bom', version: '2.25.0' },
      { group: 'com.google.guava', artifact: 'guava', version: '33.0.0-jre' },
      { group: 'org.springframework.boot', artifact: 'spring-boot-starter-web' },
      { group: 'org.apache.maven.plugins', artifact: 'maven-surefire-plugin', version: '3.2.5' },
    ]);
  });

  it('reads a fragment of a pom', () => {
    expect(pomArtifacts('<dependency><groupId>a.b</groupId><artifactId>c</artifactId></dependency>', true).artifacts).toEqual([
      { group: 'a.b', artifact: 'c' },
    ]);
    expect(pomArtifacts('<dependency><groupId>a.b</groupId><artifactId>c</artifactId></dependency>').artifacts).toEqual([]);
  });

  it('copes with broken XML', () => {
    expect(() => pomArtifacts('<project><dependencies><dependency><groupId>a')).not.toThrow();
  });
});

describe('Gradle build files', () => {
  it('finds dependency declarations in Kotlin and Groovy', () => {
    const kts = `
      plugins { id("org.springframework.boot") version "3.3.0"; kotlin("jvm") version "2.0.0" }
      val ktor = "2.3.0"
      dependencies {
          implementation("com.squareup.okhttp3:okhttp:4.12.0")
          implementation(platform("org.junit:junit-bom:5.10.2"))
          testImplementation("org.junit.jupiter:junit-jupiter")
          implementation("io.ktor:ktor-server-core:$ktor")
          implementation("com.example:dynamic:1.+")
          debugImplementation("com.squareup.leakcanary:leakcanary-android:2.14")
          implementation(project(":core"))
          // implementation("commented:out:1.0")
          /* implementation("block:comment:1.0") */
      }
      tasks.register("x") { args("org.example:not-a-dependency:1.0") }
    `;
    expect(gradleArtifacts(kts)).toEqual([
      { group: 'com.squareup.okhttp3', artifact: 'okhttp', version: '4.12.0' },
      { group: 'org.junit', artifact: 'junit-bom', version: '5.10.2' },
      { group: 'org.junit.jupiter', artifact: 'junit-jupiter' },
      { group: 'io.ktor', artifact: 'ktor-server-core' },
      { group: 'com.example', artifact: 'dynamic' },
      { group: 'com.squareup.leakcanary', artifact: 'leakcanary-android', version: '2.14' },
    ]);
    const groovy = `dependencies {\n  implementation 'com.google.guava:guava:33.0.0-jre'\n  testImplementation group: 'junit', name: 'junit', version: '4.13.2'\n  classpath "com.android.tools.build:gradle:8.4.0"\n}`;
    expect(gradleArtifacts(groovy)).toEqual([
      { group: 'com.google.guava', artifact: 'guava', version: '33.0.0-jre' },
      { group: 'com.android.tools.build', artifact: 'gradle', version: '8.4.0' },
      { group: 'junit', artifact: 'junit', version: '4.13.2' },
    ]);
  });
});

describe('version catalogs', () => {
  it('reads every way of naming a library', () => {
    const toml = `
[versions]
guava = "33.0.0-jre"
okhttp = { strictly = "4.12.0" }

[libraries]
guava = { module = "com.google.guava:guava", version.ref = "guava" }
okhttp = { group = "com.squareup.okhttp3", name = "okhttp", version.ref = "okhttp" }
junit = "junit:junit:4.13.2"
bom = { module = "org.junit:junit-bom", version = { require = "5.10.2" } }
managed = { module = "org.springframework.boot:spring-boot-starter-web" }

[plugins]
spring = { id = "org.springframework.boot", version = "3.3.0" }
`;
    expect(catalogArtifacts(toml)).toEqual([
      { group: 'com.google.guava', artifact: 'guava', version: '33.0.0-jre' },
      { group: 'com.squareup.okhttp3', artifact: 'okhttp', version: '4.12.0' },
      { group: 'junit', artifact: 'junit', version: '4.13.2' },
      { group: 'org.junit', artifact: 'junit-bom', version: '5.10.2' },
      { group: 'org.springframework.boot', artifact: 'spring-boot-starter-web' },
      // No plugin: its marker is on plugins.gradle.org, so Maven Central would call it "not found".
    ]);
    expect(catalogArtifacts('[libraries\nbroken')).toEqual([]);
  });
});

describe('what an edit adds', () => {
  it('knows build files', () => {
    expect(['pom.xml', 'C:\\p\\build.gradle.kts', '/p/settings.gradle', '/p/gradle/libs.versions.toml', 'POM.XML'].map(buildFileKind)).toEqual([
      'pom',
      'gradle',
      'gradle',
      'catalog',
      'pom',
    ]);
    expect(buildFileKind('/p/package.json')).toBeUndefined();
  });

  it('counts new artifacts and new versions, not what was already there', () => {
    const before = 'dependencies { implementation("a.b:c:1.0") }';
    const after = 'dependencies { implementation("a.b:c:1.1"); implementation("x.y:z:2.0"); implementation("a.b:c:1.1") }';
    expect(addedArtifacts(before, after, 'gradle')).toEqual([
      { group: 'a.b', artifact: 'c', version: '1.1' },
      { group: 'x.y', artifact: 'z', version: '2.0' },
    ]);
  });

  it("leaves out the project's own groups and private ones", () => {
    const after = 'group = "com.acme"\ndependencies { implementation("com.acme.billing:api:1.0"); implementation("corp.internal:lib:2"); implementation("org.real:lib:1") }';
    expect(addedArtifacts('', after, 'gradle', ['corp.internal'])).toEqual([{ group: 'org.real', artifact: 'lib', version: '1' }]);
    expect(privateGroups({ PKGSNIFF_MAVEN_PRIVATE_GROUPS: ' com.acme, org.acme ,' })).toEqual(['com.acme', 'org.acme']);
  });

  const file = 'C:\\proj\\pom.xml';
  const disk = POM.replace(/\n/g, '\r\n'); // Windows line endings on disk
  const read = () => disk;
  const newDep = '<dependency><groupId>org.jsoup</groupId><artifactId>jsoup</artifactId><version>1.17.2</version></dependency>';

  it('replays Edit, MultiEdit and Write', () => {
    const edit: EditEvent = {
      tool_name: 'Edit',
      tool_input: { file_path: file, old_string: '  <dependencies>\n    <dependency>\n      <groupId>com.google.guava', new_string: `  <dependencies>\n    ${newDep}\n    <dependency>\n      <groupId>com.google.guava` },
    };
    expect(artifactsAdded(edit, read, [])).toEqual([{ group: 'org.jsoup', artifact: 'jsoup', version: '1.17.2' }]);

    const multi: EditEvent = {
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: file,
        edits: [
          { old_string: '<guava.version>33.0.0-jre</guava.version>', new_string: '<guava.version>33.1.0-jre</guava.version>' },
          { old_string: '<artifactId>shop</artifactId>', new_string: '<artifactId>shop</artifactId>' },
        ],
      },
    };
    expect(artifactsAdded(multi, read, [])).toEqual([{ group: 'com.google.guava', artifact: 'guava', version: '33.1.0-jre' }]);

    const write: EditEvent = { tool_name: 'Write', tool_input: { file_path: file, content: POM.replace('</dependencies>\n  <build>', `${newDep}</dependencies>\n  <build>`) } };
    expect(artifactsAdded(write, read, [])).toEqual([{ group: 'org.jsoup', artifact: 'jsoup', version: '1.17.2' }]);
    expect(artifactsAdded({ tool_name: 'Write', tool_input: { file_path: file, content: POM } }, () => { throw new Error('ENOENT'); }, []).length).toBe(5);
  });

  it("judges an edit's new text by itself when the edit doesn't replay", () => {
    const stale: EditEvent = { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'text that is not there', new_string: `${newDep}<dependency><groupId>com.google.guava</groupId><artifactId>guava</artifactId><version>33.0.0-jre</version></dependency>` } };
    expect(artifactsAdded(stale, read, [])).toEqual([{ group: 'org.jsoup', artifact: 'jsoup', version: '1.17.2' }]);
  });

  it('ignores files that are not build files', () => {
    expect(artifactsAdded({ tool_name: 'Write', tool_input: { file_path: 'notes.md', content: newDep } }, read, [])).toEqual([]);
  });
});

describe('decideEdit', () => {
  const result = (verdict: 'pass' | 'block', requests: PackageRequest[]): GuardResult => ({
    ecosystem: 'maven',
    checks: [],
    verdict,
    elapsedMs: 1,
    mode: 'default',
    reports: requests.map((request) => ({
      request,
      verdict,
      findings: verdict === 'block' ? [{ check: 'existence', severity: 'block', message: 'Not found on Maven Central.' }] : [],
    })),
  });
  const event = (content: string): EditEvent => ({ tool_name: 'Write', cwd: '/proj', tool_input: { file_path: '/proj/build.gradle.kts', content } });

  it('blocks an edit that adds an artifact that fails, and says what to do', async () => {
    const asked: PackageRequest[][] = [];
    const outcome = await decideEdit(event('dependencies { implementation("com.google.gson:gson:2.10.1") }'), {
      read: () => '',
      privateGroups: [],
      check: async (requests) => {
        asked.push(requests);
        return result('block', requests);
      },
    });
    expect(asked).toEqual([[{ raw: 'com.google.gson:gson:2.10.1', name: 'com.google.gson:gson', range: '2.10.1' }]]);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('pkgsniff blocked this edit to build.gradle.kts: it adds a dependency that fails the checks.');
    expect(outcome.stderr).toContain('com.google.gson:gson:2.10.1\n  x Not found on Maven Central.');
    expect(outcome.stderr).toContain('pkgsniff gradle add <groupId:artifactId>');
  });

  it('lets other edits through without asking anything', async () => {
    let asked = false;
    const deps = { read: () => '', privateGroups: [], check: async (r: PackageRequest[]) => ((asked = true), result('pass', r)) };
    expect(await decideEdit(event('dependencies { implementation(project(":core")) }'), deps)).toEqual({ exitCode: 0, stderr: '' });
    expect(asked).toBe(false);
    expect((await decideEdit(event('dependencies { implementation("org.real:lib:1.0") }'), deps)).exitCode).toBe(0);
    expect(asked).toBe(true);
  });
});

describe('the hook pre-check for edits', () => {
  const edit = (tool: string, file: string) => JSON.stringify({ tool_name: tool, tool_input: { file_path: file, content: 'x' } });

  it('only wakes the hook for build files', () => {
    expect(mightInstall(edit('Edit', 'C:\\proj\\pom.xml'))).toBe(true);
    expect(mightInstall(edit('Write', '/proj/app/build.gradle.kts'))).toBe(true);
    expect(mightInstall(edit('MultiEdit', '/proj/gradle/libs.versions.toml'))).toBe(true);
    expect(mightInstall(edit('Edit', '/proj/src/Main.java'))).toBe(false);
    expect(mightInstall(edit('Edit', '/proj/docs/pom.xml.md'))).toBe(false);
    expect(mightInstall(edit('Read', '/proj/pom.xml'))).toBe(false);
  });
});
