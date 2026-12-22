const { Sequelize, DataTypes } = require('sequelize');
const logger = require('../config/logger');

/**
 * Automatically handle schema updates that sequelize.sync({ alter: true }) might miss 
 * or fail at in restricted environments like cPanel.
 */
async function runMigrations(sequelize) {
    const queryInterface = sequelize.getQueryInterface();

    logger.info('🔍 Checking database schema for required updates...');

    try {
        // Helper to check if table exists
        const tableExists = async (tableName) => {
            try {
                await queryInterface.describeTable(tableName);
                return true;
            } catch (e) {
                return false;
            }
        };

        // 1. Ensure 'posts' table has 'sub_type' and correct 'type' ENUM
        if (await tableExists('posts')) {
            const postsTable = await queryInterface.describeTable('posts');

            // Add sub_type if missing
            if (!postsTable.sub_type) {
                logger.info('⚠️ Missing column "sub_type" in "posts" table. Adding it...');
                await queryInterface.addColumn('posts', 'sub_type', {
                    type: DataTypes.STRING,
                    allowNull: true
                });
                logger.info('✅ Column "sub_type" added successfully.');
            }

            // Update type ENUM for MySQL (Sequelize often fails at this in production)
            if (sequelize.options.dialect === 'mysql') {
                logger.info('🔄 Checking "type" ENUM values in MySQL...');
                try {
                    // We can safely run this; it adds 'CSR' and 'Training' if they were missing
                    await sequelize.query("ALTER TABLE posts MODIFY COLUMN type ENUM('News', 'Event', 'Article', 'Training', 'CSR') DEFAULT 'News'");
                    logger.info('✅ Column "type" ENUM updated successfully.');

                    // Fix existing posts that were saved with empty string due to ENUM mismatch
                    const [results] = await sequelize.query("UPDATE posts SET type = 'CSR' WHERE (type = '' OR type IS NULL) AND sub_type IS NOT NULL AND sub_type != ''");
                    if (results.affectedRows > 0) {
                        logger.info(`✅ Repaired ${results.affectedRows} CSR posts with missing type.`);
                    }

                    const [newsResults] = await sequelize.query("UPDATE posts SET type = 'News' WHERE (type = '' OR type IS NULL) AND (sub_type IS NULL OR sub_type = '')");
                    if (newsResults.affectedRows > 0) {
                        logger.info(`✅ Repaired ${newsResults.affectedRows} News posts with missing type.`);
                    }
                } catch (err) {
                    logger.error(`⚠️ Failed to update ENUM via raw query: ${err.message}`);
                }

                // Ensure MySQL tables and text columns support utf8mb4 (Bengali and unicode characters)
                try {
                    logger.info('🔄 Ensuring utf8mb4 encoding on MySQL tables...');
                    const tablesToConvert = [
                        'posts',
                        'projects',
                        'publications',
                        'team_members',
                        'comments',
                        'custom_forms',
                        'form_fields',
                        'form_responses',
                        'form_submissions',
                        'partners',
                        'global_settings'
                    ];

                    for (const tbl of tablesToConvert) {
                        if (await tableExists(tbl)) {
                            await sequelize.query(`ALTER TABLE \`${tbl}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
                        }
                    }
                    logger.info('✅ Tables successfully converted to utf8mb4_unicode_ci.');
                } catch (err) {
                    logger.error(`⚠️ Failed to convert tables to utf8mb4: ${err.message}`);
                }
            }
        }

        // 2. Explicitly handle 'global_settings' creation if sync is slow
        if (!(await tableExists('global_settings'))) {
            logger.info('⚠️ Table "global_settings" missing. Creating manually...');
            await queryInterface.createTable('global_settings', {
                id: {
                    type: DataTypes.INTEGER,
                    primaryKey: true,
                    autoIncrement: true
                },
                key: {
                    type: DataTypes.STRING,
                    unique: true,
                    allowNull: false
                },
                value: {
                    type: DataTypes.TEXT
                },
                createdAt: {
                    type: DataTypes.DATE,
                    allowNull: false
                },
                updatedAt: {
                    type: DataTypes.DATE,
                    allowNull: false
                }
            });
            logger.info('✅ Table "global_settings" created successfully.');
        }

        // 3. Ensure 'team_members' table has 'email' and 'linkedin' columns
        if (await tableExists('team_members')) {
            const teamTable = await queryInterface.describeTable('team_members');

            if (!teamTable.email) {
                logger.info('⚠️ Missing column "email" in "team_members" table. Adding it...');
                await queryInterface.addColumn('team_members', 'email', {
                    type: DataTypes.STRING,
                    allowNull: true
                });
                logger.info('✅ Column "email" added successfully.');
            }

            if (!teamTable.linkedin) {
                logger.info('⚠️ Missing column "linkedin" in "team_members" table. Adding it...');
                await queryInterface.addColumn('team_members', 'linkedin', {
                    type: DataTypes.STRING,
                    allowNull: true
                });
                logger.info('✅ Column "linkedin" added successfully.');
            }
        }

        // 4. Ensure 'image_url' columns are LONGTEXT for all relevant tables
        const tablesToUpdate = ['posts', 'team_members', 'projects', 'publications'];
        for (const tableName of tablesToUpdate) {
            if (await tableExists(tableName)) {
                const tableInfo = await queryInterface.describeTable(tableName);
                if (tableInfo.image_url) {
                    // For MySQL, we want to ensure it's LONGTEXT. 
                    // describeTable for MySQL returns 'longtext' if it's LONGTEXT.
                    const currentType = tableInfo.image_url.type.toLowerCase();
                    if (!currentType.includes('text') && !currentType.includes('longtext')) {
                        logger.info(`🔄 Updating "image_url" in "${tableName}" to LONGTEXT...`);
                        await queryInterface.changeColumn(tableName, 'image_url', {
                            type: DataTypes.TEXT('long'),
                            allowNull: true
                        });
                        logger.info(`✅ Table "${tableName}" image_url updated successfully.`);
                    }
                }
            }
        }

        // 5. Ensure 'partners' table exists
        if (!(await tableExists('partners'))) {
            logger.info('⚠️ Table "partners" missing. Creating manually...');
            await queryInterface.createTable('partners', {
                id: {
                    type: DataTypes.INTEGER,
                    primaryKey: true,
                    autoIncrement: true
                },
                name: {
                    type: DataTypes.STRING,
                    allowNull: false
                },
                category: {
                    type: DataTypes.STRING,
                    allowNull: false
                },
                logo_url: {
                    type: DataTypes.TEXT('long'),
                    allowNull: true
                },
                display_order: {
                    type: DataTypes.INTEGER,
                    defaultValue: 0
                },
                createdAt: {
                    type: DataTypes.DATE,
                    allowNull: false
                },
                updatedAt: {
                    type: DataTypes.DATE,
                    allowNull: false
                }
            });
            logger.info('✅ Table "partners" created successfully.');
        }

        // 6. Ensure 'form_fields.type' ENUM includes 'pdf' (MySQL)
        // Certificates: create the tables if the automatic sync could not (common on cPanel).
        // Model.sync() without alter only runs CREATE TABLE IF NOT EXISTS. Templates first (foreign key).
        for (const modelName of ['certificate_template', 'certificate']) {
            const model = sequelize.models[modelName];
            const tableName = model && model.getTableName();
            if (model && !(await tableExists(tableName))) {
                try {
                    logger.info(`⚠️ Table "${tableName}" missing. Creating...`);
                    await model.sync();
                    logger.info(`✅ Table "${tableName}" created.`);
                } catch (err) {
                    logger.error(`⚠️ Failed to create "${tableName}": ${err.message}`);
                }
            }
        }

        if (await tableExists('form_fields')) {
            if (sequelize.getDialect() === 'mysql') {
                const ffInfo = await queryInterface.describeTable('form_fields');
                if (ffInfo.type && !String(ffInfo.type.type).toLowerCase().includes("'pdf'")) {
                    logger.info('🔄 Adding "pdf" to form_fields.type ENUM...');
                    await sequelize.query(
                        "ALTER TABLE form_fields MODIFY COLUMN type ENUM('text','email','textarea','select','checkbox','number','pdf') NOT NULL"
                    );
                    logger.info('✅ form_fields.type ENUM updated.');
                }
            }
        }

        // 7. Ensure MoRPH Hardship Grant 2027 form exists with proper line breaks
        if ((await tableExists('custom_forms')) && (await tableExists('form_fields'))) {
            const { CustomForm, FormField } = require('../models');
            const description = [
                'MOULOVIBARI RESEARCH AND PARTNERSHIP HUB (MoRPH)\nGrant Circular No.: MoRPH/HG/2027/01',
                'Moulovibari Research and Partnership Hub (MoRPH) invites applications from departments of UGC-recognised public universities in Bangladesh for the MoRPH Hardship Grant 2027, aimed at supporting economically disadvantaged university students.',
                'Each selected department will receive BDT 50,000 to support five nominated students, with each student receiving BDT 10,000.',
                'Departments are required to complete this form and upload a single PDF containing the Departmental Application Letter, List of Nominated Students, and University Forwarding Letter.',
                'Please ensure that all information is accurate and that the uploaded documents are complete and duly signed and sealed where applicable.',
                'Application Deadline: 31 December 2026.'
            ].join('\n\n');

            const pdfInstructions = [
                'Accepted: Single PDF (.pdf, max 15MB).',
                'The uploaded PDF must contain all three required documents:',
                '• Departmental Application Letter signed by the Department Chairman.',
                '• List of Five Nominated Students, including their academic information and financial circumstances.',
                '• University Forwarding Letter, signed and sealed by the Registrar, explicitly forwarding and endorsing the departmental application.'
            ].join('\n');

            const existingGrantForm = await CustomForm.findOne({
                where: { slug: 'morph-hardship-grant-2027' }
            });
            if (!existingGrantForm) {
                logger.info('🔄 Seeding MoRPH Hardship Grant 2027 form...');
                const grantForm = await CustomForm.create({
                    title: 'MoRPH Hardship Grant 2027',
                    slug: 'morph-hardship-grant-2027',
                    description,
                    status: 'Active'
                });

                await FormField.bulkCreate([
                    {
                        customFormId: grantForm.id,
                        name: 'university_name',
                        type: 'text',
                        label: 'Name of University',
                        required: true,
                        options: '',
                        order: 0
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'department_name',
                        type: 'text',
                        label: 'Name of Department',
                        required: true,
                        options: '',
                        order: 1
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'chairman_name',
                        type: 'text',
                        label: 'Name of Department Chairman',
                        required: true,
                        options: '',
                        order: 2
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'official_email',
                        type: 'email',
                        label: 'Official Email Address',
                        required: true,
                        options: '',
                        order: 3
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'contact_number',
                        type: 'text',
                        label: 'Contact Number',
                        required: true,
                        options: '',
                        order: 4
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'combined_application_pdf',
                        type: 'pdf',
                        label: 'Upload Combined Application PDF',
                        required: true,
                        options: pdfInstructions,
                        order: 5
                    },
                    {
                        customFormId: grantForm.id,
                        name: 'declaration_confirmed',
                        type: 'checkbox',
                        label: 'Declaration and Confirmation',
                        required: true,
                        options: 'I hereby declare that the information provided in this application and the attached documents is true and accurate to the best of my knowledge. I confirm that the nominated students meet the eligibility criteria of the MoRPH Hardship Grant 2027. I understand that MoRPH reserves the right to verify the submitted information and that submission of this application does not guarantee selection.',
                        order: 6
                    }
                ]);
                logger.info('✅ MoRPH Hardship Grant 2027 form seeded.');
            } else if (!String(existingGrantForm.description || '').includes('MOULOVIBARI RESEARCH AND PARTNERSHIP HUB')) {
                logger.info('🔄 Updating MoRPH Hardship Grant 2027 form formatting...');
                await existingGrantForm.update({ description });
                await FormField.update(
                    { options: pdfInstructions },
                    { where: { customFormId: existingGrantForm.id, name: 'combined_application_pdf' } }
                );
                logger.info('✅ MoRPH Hardship Grant 2027 form formatting updated.');
            }
        }

        logger.info('✅ Database schema check complete.');
    } catch (error) {
        logger.error(`❌ Migration process encountered an error: ${error.message}`);
    }
}

module.exports = { runMigrations };
